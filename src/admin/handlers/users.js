import { enqueueSubjectEvent } from '../../subjects/events.js';
import {
  createUser,
  deleteUserAccount,
  revokeUserSessions as revokeSessionRows,
} from '../../accounts.js';
import { dispatchAllBackchannelLogouts } from '../../oidc/backchannel.js';
import { endOwnerAgentSessions, sendDeletionLogouts } from '../../agents.js';
import { removeAllPasskeys } from '../../passkeys.js';
import { isReservedAgentEmail } from '../../agentRules.js';
import { buildOtpAuthUri, encryptTotpSecret, generateTotpSecret } from '../../totp.js';
import { AdminError } from '../errors.js';
import { page } from '../paging.js';
import { userJson, USER_GROUP_BY, USER_SELECT } from '../serialize.js';
import { errorFields, logger } from '../../logger.js';
import { resolveStoredSubject } from '../../mcp/identity.js';
import {
  agentAccountRefused,
  conflict,
  emailKeyset,
  escapeLike,
  inTransaction,
  isUniqueViolation,
  listingCursor,
  listingKeyOf,
  notFound,
  resolveGroup,
  resolveUser,
} from '../handlerHelpers.js';

/** @typedef {import('../types.js').HandlerContext} HandlerContext */
/**
 * The router also passes the verified identity scope and mode, which HandlerContext does not declare.
 * @typedef {HandlerContext & {
 *   identityScope?: { ownerUserId: string, authKind: 'oauth' | 'admin_token', authClientKey: string } | null,
 *   identityMode?: 'open' | 'pseudo_ref' | 'ref_only',
 *   identitySession?: { hash: string | null },
 * }} IdentityHandlerContext
 */
/** @typedef {import('../types.js').HandlerResult} HandlerResult */
/** @typedef {import('pg').PoolClient} PoolClient */

const USER_BY_ID = `${USER_SELECT} WHERE u.id = $1 ${USER_GROUP_BY}`;

/**
 * SQL that keeps the agent placeholder domain out of email matches (search never finds it).
 * Agents' confirmed addresses are in other domains, so they still match.
 */
const NOT_PLACEHOLDER = "u.email NOT ILIKE '%@agents.invalid'";

/** @param {string} email */
const normalizeEmail = (email) => email.trim().toLowerCase();

/**
 * @param {string | null | undefined} label
 * @returns {{ email: string | null, name: string | null }}
 */
function extractEmailAndName(label) {
  if (!label || typeof label !== 'string') return { email: null, name: null };
  const trimmed = label.trim();
  const angleMatch = /^(.*?)\s*<([^>@]+@[^>@]+)>$/.exec(trimmed);
  if (angleMatch) {
    return { name: angleMatch[1].trim() || null, email: angleMatch[2].trim() };
  }
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return { email: trimmed, name: null };
  }
  return { email: null, name: trimmed || null };
}

/**
 * Lock every active admin, in id order. Each transaction that can remove an admin takes this lock
 * first, so concurrent changes to the admins are serialised and cannot both pass the last-admin check.
 * @param {PoolClient} client
 * @returns {Promise<string[]>} ids of the active admins
 */
async function lockActiveAdmins(client) {
  const { rows } = await client.query(
    "SELECT id FROM users WHERE is_admin AND status = 'active' ORDER BY id FOR UPDATE",
  );
  return rows.map((row) => row.id);
}

/**
 * Throws 409 `last_admin` unless an active admin other than `userId` exists.
 * Call only when the change takes `userId` out of the active admins.
 * @param {string[]} activeAdmins from lockActiveAdmins
 * @param {string} userId
 */
function assertOtherAdminRemains(activeAdmins, userId) {
  if (!activeAdmins.some((id) => id !== userId)) {
    throw new AdminError(409, 'last_admin', 'This change would leave no active admin');
  }
}

/**
 * Revoke the user's admin tokens. Their next call fails with 401.
 * @param {import('pg').Pool | PoolClient} client
 * @param {string} userId
 */
async function revokeAdminTokens(client, userId) {
  await client.query(
    'UPDATE admin_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
    [userId],
  );
}

/** @param {unknown} err */
function mapEmailConflict(err) {
  if (isUniqueViolation(err)) return conflict('Email address already in use');
  return err;
}

/**
 * After an administrator disables a person or an agent: back-channel logout to the clients (and,
 * for a person, to each agent), then revoke sessions and admin tokens. Failures are logged, and the
 * revocation still runs.
 * @param {HandlerContext} ctx
 * @param {string} userId
 */
async function endSessionsAfterDisable(ctx, userId) {
  const deps = { pool: ctx.pool, config: ctx.config, getProvider: ctx.getProvider };
  try {
    await dispatchAllBackchannelLogouts({ ...deps, userId, reason: 'admin_disabled' });
  } catch (err) {
    logger.warn(
      { err: errorFields(err), userId },
      'dispatchAllBackchannelLogouts failed on disable',
    );
  }
  try {
    await endOwnerAgentSessions(deps, userId, 'owner_disabled');
  } catch (err) {
    logger.warn({ err: errorFields(err), userId }, 'ending agent sessions failed on disable');
  }
  await revokeSessionRows(ctx.pool, userId);
  await revokeAdminTokens(ctx.pool, userId);
}

/**
 * Refuse (409 last_admin) when deleting or disabling `userId` would leave no active admin. A read
 * only check, made before any logout goes out; the transaction checks again under lock.
 * @param {import('pg').Pool} pool
 * @param {string} userId
 */
async function assertNotLastAdminIfActive(pool, userId) {
  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM users WHERE is_admin AND status = 'active' AND id <> $1",
    [userId],
  );
  const { rows: self } = await pool.query('SELECT status, is_admin FROM users WHERE id = $1', [
    userId,
  ]);
  const user = self[0];
  if (user && user.status === 'active' && user.is_admin && rows[0].n === 0) {
    throw new AdminError(409, 'last_admin', 'This change would leave no active admin');
  }
}

export const handlers = {
  /**
   * Filters combine with AND. Ordered by email, people without an address last; keyset paging.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async listUsers(ctx) {
    const {
      q,
      name,
      title,
      email,
      status,
      is_admin: isAdmin,
      group_id: groupId,
      group_prefix: groupPrefix,
      has_activates_at: hasActivatesAt,
      activates_after: activatesAfter,
      activates_before: activatesBefore,
      has_disables_at: hasDisablesAt,
      disables_after: disablesAfter,
      disables_before: disablesBefore,
      account_type: accountTypeFilter,
      owner,
      limit,
    } = ctx.query;
    // Default applied here, not by the spec: `owner` implies agents, otherwise people.
    const accountType = accountTypeFilter ?? (owner === undefined ? 'person' : 'agent');
    const identityMode = /** @type {IdentityHandlerContext} */ (ctx).identityMode;
    if (identityMode && identityMode !== 'open' && accountType !== 'person') {
      throw new AdminError(
        400,
        'invalid_request',
        'Agent accounts are not listed in restricted identity mode',
        [{ path: '/account_type', message: 'only person is listed in restricted identity mode' }],
      );
    }
    const ownerId = owner === undefined ? null : String((await resolveUser(ctx.pool, owner)).id);
    const pattern = q === undefined ? null : `%${escapeLike(q)}%`;
    const namePattern = name === undefined ? null : `%${escapeLike(name)}%`;
    const titlePattern = title === undefined ? null : `%${escapeLike(title)}%`;
    // Restricted modes list in a random order per listing (docs/mcp-unlinkable-identities.md, rule 6).
    const restricted = Boolean(identityMode && identityMode !== 'open');
    const listing = restricted
      ? listingCursor(ctx.query.cursor, ctx.config.keyEncryptionSecret, ctx)
      : null;
    const after = restricted
      ? { mode: 0, email: null, id: null }
      : emailKeyset(ctx.query.cursor, ctx.config.keyEncryptionSecret);
    const randomWhere = restricted
      ? `
          AND ($22::text IS NULL OR encode(sha256(convert_to($21::text || u.id::text, 'UTF8')), 'hex') > $22::text)`
      : '';
    const orderBy = restricted
      ? "encode(sha256(convert_to($21::text || u.id::text, 'UTF8')), 'hex') ASC"
      : 'u.email ASC NULLS LAST, u.id ASC';
    const { rows } = await ctx.pool.query(
      `${USER_SELECT}
        WHERE ($18::text = 'all' OR u.account_type = $18)
          AND ($17::uuid IS NULL OR u.owner_user_id = $17::uuid)
          AND ($1::text IS NULL OR (u.email ILIKE $1 AND ${NOT_PLACEHOLDER}) OR u.display_name ILIKE $1 OR u.title ILIKE $1)
          AND ($2::text IS NULL OR (u.email = $2 AND ${NOT_PLACEHOLDER}))
          AND ($3::text IS NULL OR u.status = $3)
          AND ($4::boolean IS NULL OR u.is_admin = $4)
          AND ($5::text IS NULL OR EXISTS (
                SELECT 1 FROM user_effective_groups ueg
                JOIN groups g ON g.id = ueg.group_id
                WHERE ueg.user_id = u.id
                  AND (g.name = $5 OR (CASE WHEN $5 ~ '^[0-9]+$' THEN g.id = $5::bigint ELSE false END))))
          AND ($6::text IS NULL OR EXISTS (
                SELECT 1 FROM user_effective_groups ueg
                JOIN groups g ON g.id = ueg.group_id
                WHERE ueg.user_id = u.id
                  AND (g.name = $6 OR left(g.name, length($6) + 1) = $6 || '/')))
          AND ($7::text IS NULL OR u.display_name ILIKE $7)
          AND ($8::text IS NULL OR u.title ILIKE $8)
          AND ($9::int = 0
               OR ($9::int = 1 AND (u.email > $19::text OR u.email IS NULL))
               OR ($9::int = 2 AND u.email IS NULL AND u.id > $20::uuid))
          AND ($11::boolean IS NULL OR (($11 AND u.activates_at IS NOT NULL) OR (NOT $11 AND u.activates_at IS NULL)))
          AND ($12::timestamptz IS NULL OR u.activates_at >= $12)
          AND ($13::timestamptz IS NULL OR u.activates_at < $13)
          AND ($14::boolean IS NULL OR (($14 AND u.disables_at IS NOT NULL) OR (NOT $14 AND u.disables_at IS NULL)))
          AND ($15::timestamptz IS NULL OR u.disables_at >= $15)
          AND ($16::timestamptz IS NULL OR u.disables_at < $16)${randomWhere}
        ${USER_GROUP_BY}
        ORDER BY ${orderBy}
        LIMIT $10`,
      [
        pattern,
        email === undefined ? null : normalizeEmail(email),
        status ?? null,
        isAdmin ?? null,
        groupId === undefined ? null : String(groupId),
        groupPrefix ?? null,
        namePattern,
        titlePattern,
        after.mode,
        limit + 1,
        hasActivatesAt ?? null,
        activatesAfter === undefined ? null : new Date(activatesAfter),
        activatesBefore === undefined ? null : new Date(activatesBefore),
        hasDisablesAt ?? null,
        disablesAfter === undefined ? null : new Date(disablesAfter),
        disablesBefore === undefined ? null : new Date(disablesBefore),
        ownerId,
        accountType,
        after.email,
        after.id,
        ...(listing ? [listing.seed, listing.after] : []),
      ],
    );
    const result = page(
      rows,
      limit,
      listing
        ? listingKeyOf(listing.seed, listing.sessionHash)
        : (/** @type {any} */ row) => ({ email: row.email, id: row.id }),
      ctx.config.keyEncryptionSecret,
    );
    return { body: { items: result.items.map(userJson), next_cursor: result.next_cursor } };
  },

  /**
   * The user joins the default groups. Any email domain is allowed.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async createUser(ctx) {
    const {
      email,
      ref,
      display_name: displayName,
      title,
      phone_number: phoneNumber,
      activates_at: activatesAt,
      disables_at: disablesAt,
      is_admin: isAdmin,
      groups,
      account_type: accountType = 'person',
    } = ctx.body;
    if (accountType === 'agent') {
      throw agentAccountRefused(
        'Agents are created by their owner on the account pages, not through the admin API',
      );
    }

    // The router has already resolved any reference to `subject:<id>` (an unlinked identity of the owner).
    let effectiveRef = ref;
    let effectiveEmail = email;
    if (
      !effectiveRef &&
      typeof effectiveEmail === 'string' &&
      effectiveEmail.startsWith('subject:')
    ) {
      effectiveRef = effectiveEmail;
      effectiveEmail = undefined;
    }

    let subject = null;
    let identityOwnerUserId = null;
    if (effectiveRef) {
      identityOwnerUserId =
        /** @type {IdentityHandlerContext} */ (ctx).identityScope?.ownerUserId ?? ctx.actor.userId;
      subject = await resolveStoredSubject(ctx.pool, identityOwnerUserId, effectiveRef);
      if (subject.tunnus_user_id) {
        throw new AdminError(
          409,
          'conflict',
          'This identity is already linked to a Tunnus account',
        );
      }
    }

    let resolvedEmail = effectiveEmail;
    let resolvedName = displayName;
    if (subject) {
      const parsed = extractEmailAndName(subject.label);
      if (!resolvedEmail && parsed.email) {
        resolvedEmail = parsed.email;
      }
      if (!resolvedName && parsed.name) {
        resolvedName = parsed.name;
      }
    }

    if (!resolvedEmail) {
      throw new AdminError(
        400,
        'invalid_request',
        effectiveRef
          ? 'Email is required when reference identity label does not contain a valid email address'
          : 'Either email or ref must be provided',
      );
    }

    if (isReservedAgentEmail(normalizeEmail(resolvedEmail))) {
      throw new AdminError(400, 'invalid_request', 'This email address is reserved');
    }

    let id;
    try {
      id = await inTransaction(ctx.pool, async (client) => {
        const newId = await createUser(
          client,
          normalizeEmail(resolvedEmail),
          ctx.config.defaultGroups,
          resolvedName,
        );
        if (subject && identityOwnerUserId) {
          await client.query(
            `UPDATE mcp_identity_subjects
                SET tunnus_user_id = $1, updated_at = now()
              WHERE id = $2 AND owner_user_id = $3 AND tunnus_user_id IS NULL`,
            [newId, subject.id, identityOwnerUserId],
          );
        }
        const updates = [];
        const params = [newId];
        if (isAdmin) {
          updates.push('is_admin = true');
        }
        if (title !== undefined) {
          params.push(title ? title.trim() : null);
          updates.push(`title = $${params.length}`);
        }
        if (phoneNumber !== undefined) {
          params.push(phoneNumber ? phoneNumber.trim() : null);
          updates.push(`phone_number = $${params.length}`);
        }
        if (activatesAt !== undefined) {
          params.push(activatesAt ? new Date(activatesAt) : null);
          updates.push(`activates_at = $${params.length}`);
        }
        if (disablesAt !== undefined) {
          params.push(disablesAt ? new Date(disablesAt) : null);
          updates.push(`disables_at = $${params.length}`);
        }
        if (updates.length > 0) {
          await client.query(`UPDATE users SET ${updates.join(', ')} WHERE id = $1`, params);
        }
        if (Array.isArray(groups) && groups.length > 0) {
          for (const groupRef of groups) {
            const g = await resolveGroup(client, groupRef);
            await client.query(
              `INSERT INTO user_groups (user_id, group_id, granted_by) VALUES ($1, $2, $3)
               ON CONFLICT (user_id, group_id) DO NOTHING`,
              [newId, g.id, ctx.actor?.userId ?? null],
            );
          }
        }
        return newId;
      });
    } catch (err) {
      throw mapEmailConflict(err);
    }
    const { rows } = await ctx.pool.query(USER_BY_ID, [id]);
    return {
      status: 201,
      body: userJson(rows[0]),
      audit: { targetType: 'user', targetId: id, details: { is_admin: Boolean(isAdmin) } },
    };
  },

  /**
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async getUser(ctx) {
    const target = await resolveUser(ctx.pool, ctx.params.userId);
    const { rows } = await ctx.pool.query(USER_BY_ID, [target.id]);
    if (!rows[0]) throw notFound('User not found');
    return { body: userJson(rows[0]) };
  },

  /**
   * Runs in one transaction. Disabling a user sends back-channel logout after the change is
   * committed, then ends their sessions and revokes their admin tokens (see endSessionsAfterDisable).
   * Removing admin status revokes their admin tokens. Audit details name the changed fields and,
   * for status and admin flags, the new values. Email and display name values are never audited.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async updateUser(ctx) {
    const targetUser = await resolveUser(ctx.pool, ctx.params.userId);
    const userId = String(targetUser.id);
    const body = ctx.body;
    const email = body.email === undefined ? null : normalizeEmail(body.email);
    const displayName = body.display_name === undefined ? null : body.display_name.trim();
    if (displayName === '') {
      throw new AdminError(400, 'invalid_request', 'Invalid request', [
        { path: '/display_name', message: 'must not be blank' },
      ]);
    }

    const titleVal = body.title === undefined ? null : body.title ? body.title.trim() : null;
    const phoneVal =
      body.phone_number === undefined ? null : body.phone_number ? body.phone_number.trim() : null;
    const activatesVal =
      body.activates_at === undefined
        ? null
        : body.activates_at
          ? new Date(body.activates_at)
          : null;
    const disablesVal =
      body.disables_at === undefined ? null : body.disables_at ? new Date(body.disables_at) : null;
    if (email !== null && isReservedAgentEmail(email)) {
      throw new AdminError(400, 'invalid_request', 'This email address is reserved');
    }

    let result;
    try {
      result = await inTransaction(ctx.pool, async (client) => {
        const activeAdmins = await lockActiveAdmins(client);
        const { rows } = await client.query(
          'SELECT email, display_name, title, phone_number, activates_at, disables_at, status, is_admin, account_type FROM users WHERE id = $1 FOR UPDATE',
          [userId],
        );
        const before = rows[0];
        if (!before) throw notFound('User not found');
        if (before.account_type === 'agent' && body.is_admin === true) {
          throw new AdminError(409, 'agent_account', 'An agent cannot be an administrator');
        }
        // An administrator needs an address to be reached at (docs/invitations-plan.md).
        const finalEmail = email ?? before.email;
        if (body.is_admin === true && finalEmail === null) {
          throw new AdminError(409, 'email_required', 'An administrator needs an email address');
        }
        // An agent's address comes only from its owner's confirmation (docs/agent-accounts-plan.md).
        if (before.account_type === 'agent' && email !== null && email !== before.email) {
          throw new AdminError(
            409,
            'agent_account',
            "An agent's email address is set by its owner",
          );
        }

        const status = body.status ?? before.status;
        const isAdmin = body.is_admin ?? before.is_admin;
        const wasActiveAdmin = before.status === 'active' && before.is_admin;
        const isActiveAdmin = status === 'active' && isAdmin;
        if (wasActiveAdmin && !isActiveAdmin) assertOtherAdminRemains(activeAdmins, userId);

        await client.query(
          `UPDATE users
              SET email = COALESCE($2, email),
                  display_name = COALESCE($3, display_name),
                  status = COALESCE($4, status),
                  is_admin = COALESCE($5, is_admin),
                  title = CASE WHEN $6::boolean THEN $7 ELSE title END,
                  phone_number = CASE WHEN $8::boolean THEN $9 ELSE phone_number END,
                  activates_at = CASE WHEN $10::boolean THEN $11 ELSE activates_at END,
                  disables_at = CASE WHEN $12::boolean THEN $13 ELSE disables_at END,
                  disabled_at = CASE WHEN $4 = 'disabled' THEN now() WHEN $4 = 'active' THEN NULL ELSE disabled_at END,
                  -- Enabling a person who waits for approval (docs/invitations-plan.md) also clears the
                  -- wait: the database allows the flag only while the account is disabled.
                  pending_approval = CASE WHEN $4 = 'active' THEN false ELSE pending_approval END,
                  -- An administrator's status change replaces an inactivity disabling, so a leader
                  -- can never reactivate an account an administrator has decided on (src/recovery.js).
                  inactive_disabled_at = CASE WHEN $4 IS NOT NULL THEN NULL ELSE inactive_disabled_at END,
                  admin_locked = CASE
                    WHEN account_type <> 'agent' THEN false
                    WHEN $4 = 'disabled' THEN true
                    WHEN $4 = 'active' THEN false
                    ELSE admin_locked
                  END
            WHERE id = $1`,
          [
            userId,
            email,
            displayName,
            body.status ?? null,
            body.is_admin ?? null,
            body.title !== undefined,
            titleVal,
            body.phone_number !== undefined,
            phoneVal,
            body.activates_at !== undefined,
            activatesVal,
            body.disables_at !== undefined,
            disablesVal,
          ],
        );
        // Disabling revokes sessions only after the logouts are sent, below.
        if (body.is_admin === false) await revokeAdminTokens(client, userId);

        const fields = [];
        if (email !== null && email !== before.email) fields.push('email');
        if (displayName !== null && displayName !== before.display_name)
          fields.push('display_name');
        if (body.title !== undefined && titleVal !== before.title) fields.push('title');
        if (body.phone_number !== undefined && phoneVal !== before.phone_number)
          fields.push('phone_number');
        if (body.activates_at !== undefined) fields.push('activates_at');
        if (body.disables_at !== undefined) fields.push('disables_at');
        if (body.status !== undefined && body.status !== before.status) fields.push('status');
        if (body.is_admin !== undefined && body.is_admin !== before.is_admin)
          fields.push('is_admin');
        /** @type {Record<string, unknown>} */
        const details = { fields };
        if (fields.includes('status')) details.status = body.status;
        if (fields.includes('is_admin')) details.is_admin = body.is_admin;

        if (fields.includes('status')) {
          await enqueueSubjectEvent(
            client,
            body.status === 'disabled' ? 'user.disabled' : 'user.enabled',
            userId,
            'admin',
          );
        }

        const updated = await client.query(USER_BY_ID, [userId]);
        return { row: updated.rows[0], details };
      });
    } catch (err) {
      throw mapEmailConflict(err);
    }

    if (body.status === 'disabled') {
      // The change is committed. Back-channel logout goes out first, because it needs the sessions
      // that revoking would delete; then the sessions and admin tokens are revoked again.
      await endSessionsAfterDisable(ctx, userId);
    }

    return {
      body: userJson(result.row),
      audit: { targetType: 'user', targetId: userId, details: result.details },
    };
  },

  /**
   * Ends sessions, then deletes the user. Memberships and admin tokens go with the row.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async deleteUser(ctx) {
    const targetUser = await resolveUser(ctx.pool, ctx.params.userId);
    const userId = String(targetUser.id);
    await assertNotLastAdminIfActive(ctx.pool, userId);
    // Logouts go out before the rows go. The deletion revokes the sessions in its own transaction.
    try {
      await sendDeletionLogouts(
        { pool: ctx.pool, config: ctx.config, getProvider: ctx.getProvider },
        userId,
        'account_deleted',
      );
    } catch (err) {
      logger.warn({ err: errorFields(err), userId }, 'sending deletion logouts failed');
    }
    await inTransaction(ctx.pool, async (client) => {
      // Two deletions that wait on each other's rows fail in seconds, not at the statement timeout.
      await client.query("SET LOCAL lock_timeout = '2s'");
      const activeAdmins = await lockActiveAdmins(client);
      const { rows } = await client.query(
        'SELECT status, is_admin FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      const user = rows[0];
      if (!user) throw notFound('User not found');
      if (user.status === 'active' && user.is_admin) assertOtherAdminRemains(activeAdmins, userId);
      await deleteUserAccount(client, userId, { reason: 'admin' });
    });
    return { status: 204, audit: { targetType: 'user', targetId: userId } };
  },

  /**
   * Ends sessions, grants and tokens. Admin tokens are not affected.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async revokeUserSessions(ctx) {
    const targetUser = await resolveUser(ctx.pool, ctx.params.userId);
    const userId = String(targetUser.id);
    const { rowCount } = await ctx.pool.query('SELECT 1 FROM users WHERE id = $1', [userId]);
    if (!rowCount) throw notFound('User not found');
    const revoked = await revokeSessionRows(ctx.pool, userId);
    return {
      body: { revoked },
      audit: { targetType: 'user', targetId: userId, details: { revoked } },
    };
  },

  /**
   * Generate and enable TOTP for a user. Returns the secret and otpauth URI once.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async enableUserTotp(ctx) {
    const targetUser = await resolveUser(ctx.pool, ctx.params.userId);
    const userId = String(targetUser.id);
    const { rows } = await ctx.pool.query(
      'SELECT id, email, account_type FROM users WHERE id = $1',
      [userId],
    );
    const user = rows[0];
    if (!user) throw notFound('User not found');
    if (user.account_type === 'agent') {
      throw agentAccountRefused('Agents have no sign-in codes or TOTP');
    }
    // TOTP sign-in starts with an emailed code, so it cannot work without an address.
    if (user.email === null) {
      throw new AdminError(409, 'email_required', 'The user has no email address');
    }

    const { base32 } = generateTotpSecret();
    const secretEnc = encryptTotpSecret(base32, ctx.config.keyEncryptionSecret);
    await ctx.pool.query(
      `UPDATE users
          SET totp_secret_enc = $2,
              totp_enabled_at = now(),
              totp_last_step = NULL,
              totp_failed_attempts = 0,
              totp_locked_until = NULL
        WHERE id = $1`,
      [userId, secretEnc],
    );
    const issuer = ctx.config.brand.name || ctx.config.issuer;
    return {
      body: {
        secret: base32,
        otpauth_uri: buildOtpAuthUri({ secretBase32: base32, email: user.email, issuer }),
      },
      audit: { targetType: 'user', targetId: userId },
    };
  },

  /**
   * Disable and clear TOTP for a user.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async disableUserTotp(ctx) {
    const targetUser = await resolveUser(ctx.pool, ctx.params.userId);
    const userId = String(targetUser.id);
    const { rowCount } = await ctx.pool.query(
      `UPDATE users
          SET totp_secret_enc = NULL,
              totp_enabled_at = NULL,
              totp_last_step = NULL,
              totp_failed_attempts = 0,
              totp_locked_until = NULL
        WHERE id = $1`,
      [userId],
    );
    if (!rowCount) throw notFound('User not found');
    return { status: 204, audit: { targetType: 'user', targetId: userId } };
  },

  /**
   * Remove all passkeys of a user (lost or stolen device). Works with PASSKEYS_ENABLED off.
   * Does not end sessions; revokeUserSessions does that.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async removeUserPasskeys(ctx) {
    const targetUser = await resolveUser(ctx.pool, ctx.params.userId);
    const userId = String(targetUser.id);
    const removed = await removeAllPasskeys(ctx.pool, userId);
    return { status: 204, audit: { targetType: 'user', targetId: userId, details: { removed } } };
  },
};
