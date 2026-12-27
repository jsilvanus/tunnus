import { createHmac, randomBytes } from 'node:crypto';
import { GROUP_CLOSURE_SQL, isAccountUsable, loadUser } from './accounts.js';
import { audit } from './audit.js';
import { cleanPurpose, isGiveable } from './inviteRules.js';
import { deriveSubkey } from './oidc/keys.js';

/**
 * Invitations (docs/invitations-plan.md, "Phases", phase 2): making and revoking links, and the
 * leader's list. Every function takes `deps` ({ pool, config }) first, then the leader's id. Every
 * query is scoped to `inviter_id = leader`, so another leader's invitation is "not found".
 *
 * A link token is 32 random bytes. Only its HMAC is stored, so the database, the audit log and the
 * log lines never hold a usable token (test/invitations.integration.test.js checks this).
 */

/** Most groups one invitation may give. */
export const MAX_GROUPS_PER_INVITATION = 20;
/** Most invitations one leader may have open at a time. */
export const MAX_OPEN_PER_LEADER = 50;
/** Days an ended invitation stays listed, and then is deleted by the cleanup job. */
export const ENDED_KEEP_DAYS = 30;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PURPOSE_CHARS = 100;

/**
 * An error with the HTTP status and a stable code, as AgentError has.
 */
export class InviteError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   */
  constructor(status, code, message) {
    super(message);
    this.name = 'InviteError';
    this.status = status;
    this.code = code;
  }
}

/**
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function inTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** @param {{ enabled?: boolean } | undefined} invites */
function requireEnabled(invites) {
  if (invites?.enabled !== true) {
    throw new InviteError(404, 'feature_disabled', 'Invitations are not enabled');
  }
}

/**
 * The stored form of a link token: HMAC-SHA256 under a key derived from the key-encryption secret.
 * @param {{ keyEncryptionSecret: string }} config
 * @param {string} token
 */
export function tokenHash(config, token) {
  return createHmac('sha256', deriveSubkey(config.keyEncryptionSecret, 'invite-token'))
    .update(token)
    .digest('hex');
}

/**
 * The stored form of a leader's one-time form id (see createInvitation).
 * @param {{ keyEncryptionSecret: string }} config
 * @param {string} formId
 */
export function formIdHash(config, formId) {
  return createHmac('sha256', deriveSubkey(config.keyEncryptionSecret, 'invite-form'))
    .update(formId)
    .digest('hex');
}

/**
 * A whole number from a number or a string of digits, within [min, max]; otherwise null.
 * @param {unknown} raw
 * @param {number} min
 * @param {number} max
 * @returns {number | null}
 */
function wholeNumber(raw, min, max) {
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+$/.test(raw)
        ? Number(raw)
        : Number.NaN;
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

/**
 * May this account invite? The feature is on, the account is a usable person, and it is an
 * effective member of one of INVITE_GROUPS. Being an administrator is not enough.
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {string} userId
 * @param {{ invites: any }} config
 * @returns {Promise<boolean>}
 */
export async function mayInvite(db, userId, config) {
  if (config.invites?.enabled !== true) return false;
  const user = await loadUser(db, userId);
  if (!user || user.account_type !== 'person' || !isAccountUsable(user)) return false;
  const leaderGroups = /** @type {string[]} */ (config.invites.groups);
  return user.groups.some((/** @type {string} */ name) => leaderGroups.includes(name));
}

/**
 * The groups a leader may give: the groups they hold (implications included) that an administrator
 * marked `invitable`, and whose closure is safe (src/inviteRules.js). One query; the decision is
 * isGiveable.
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {string} userId
 * @param {{ invites: any }} config
 * @returns {Promise<{ id: number, name: string, description: string }[]>}
 */
export async function listGiveableGroups(db, userId, config) {
  const { rows } = await db.query(
    `${GROUP_CLOSURE_SQL},
     closure (candidate_id, group_id) AS (
       SELECT g.id, g.id FROM groups g
        WHERE g.invitable AND g.id IN (SELECT group_id FROM user_effective_groups)
       UNION
       SELECT c.candidate_id, gi.implied_group_id
         FROM closure c
         JOIN group_implications gi ON gi.source_group_id = c.group_id
     )
     SELECT cand.id, cand.name, cand.description,
            array_agg(DISTINCT cg.name) AS closure_names
       FROM closure c
       JOIN groups cand ON cand.id = c.candidate_id
       JOIN groups cg ON cg.id = c.group_id
      GROUP BY cand.id, cand.name, cand.description
      ORDER BY cand.name`,
    [userId],
  );
  const inviteGroups = /** @type {string[]} */ (config.invites.groups);
  return rows
    .filter((r) => isGiveable(r.closure_names, inviteGroups))
    .map((r) => ({ id: Number(r.id), name: r.name, description: r.description }));
}

/**
 * True when every id is a group the leader may give, and there is at least one.
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {string} userId
 * @param {unknown[]} groupIds
 * @param {{ invites: any }} config
 * @returns {Promise<boolean>}
 */
export async function mayGiveAll(db, userId, groupIds, config) {
  if (!Array.isArray(groupIds) || groupIds.length === 0) return false;
  const giveable = new Set((await listGiveableGroups(db, userId, config)).map((g) => g.id));
  return groupIds.every((id) => giveable.has(Number(id)));
}

/**
 * The SELECT of an invitation with its group names. The state is worked out on the database clock.
 * Callers add a WHERE clause and `GROUP BY i.id`.
 */
const INVITATION_SELECT = `SELECT i.id, i.inviter_id, i.purpose, i.max_uses, i.use_count,
       i.expires_at, i.revoked_at, i.created_at,
       CASE WHEN i.revoked_at IS NOT NULL THEN 'revoked'
            WHEN i.use_count >= i.max_uses THEN 'used'
            WHEN i.expires_at <= now() THEN 'expired'
            ELSE 'open' END AS state,
       COALESCE(array_agg(g.name ORDER BY g.name) FILTER (WHERE g.id IS NOT NULL), '{}') AS groups
  FROM invitations i
  LEFT JOIN invitation_groups ig ON ig.invitation_id = i.id
  LEFT JOIN groups g ON g.id = ig.group_id`;

/**
 * An invitation has ended when it is revoked (or, if it expired first, at its expiry), or when it
 * is used up or expired (at its expiry). Ended invitations stay listed for ENDED_KEEP_DAYS.
 */
const ENDED_AT = `(CASE WHEN i.revoked_at IS NOT NULL THEN LEAST(i.revoked_at, i.expires_at)
                        ELSE i.expires_at END)`;

/**
 * Record one invitation event. The audit row holds ids and numbers only.
 * @param {import('pg').PoolClient} client
 * @param {{ ip?: string | null }} options
 * @param {{ action: string, userId: string, invitationId: string, details: Record<string, unknown> }} event
 */
const auditInvitation = (client, { ip = null }, { action, userId, invitationId, details }) =>
  audit(client, {
    actorUserId: userId,
    action,
    targetType: 'invitation',
    targetId: invitationId,
    ip,
    details: { invitation_id: invitationId, ...details },
  });

/**
 * Make an invitation. The leader's row is locked (FOR SHARE), and mayInvite and mayGiveAll are
 * checked inside the transaction. Returns the id and the token, which is shown once and never
 * stored. `formId`, when given, is the one-time id of the leader's form: a second invitation with
 * the same id is refused with `duplicate_form`, so a reloaded page cannot make a second link.
 * @param {{ pool: import('pg').Pool, config: any }} deps
 * @param {string} userId
 * @param {{ purpose: unknown, groupIds: unknown[], maxUses: unknown, days: unknown, formId?: string, ip?: string | null }} input
 * @returns {Promise<{ id: string, token: string, purpose: string, groups: string[] }>}
 */
export async function createInvitation({ pool, config }, userId, input) {
  requireEnabled(config.invites);
  const purpose = cleanPurpose(input.purpose);
  if (purpose.length === 0 || Array.from(purpose).length > MAX_PURPOSE_CHARS) {
    throw new InviteError(400, 'invalid_request', 'The purpose must be 1 to 100 characters');
  }
  const groupIds = Array.isArray(input.groupIds)
    ? [...new Set(input.groupIds.map((g) => wholeNumber(g, 1, Number.MAX_SAFE_INTEGER)))]
    : [];
  if (
    groupIds.length < 1 ||
    groupIds.length > MAX_GROUPS_PER_INVITATION ||
    groupIds.some((g) => g === null)
  ) {
    throw new InviteError(400, 'invalid_request', 'Choose one to 20 groups');
  }
  const maxUses = wholeNumber(input.maxUses, 1, config.invites.maxUses);
  if (maxUses === null) {
    throw new InviteError(400, 'invalid_request', 'The number of uses is out of range');
  }
  const days = wholeNumber(input.days, 1, config.invites.maxDays);
  if (days === null)
    throw new InviteError(400, 'invalid_request', 'The number of days is out of range');

  const token = randomBytes(32).toString('base64url');
  const hash = tokenHash(config, token);
  const formHash = input.formId ? formIdHash(config, input.formId) : null;
  const ids = /** @type {number[]} */ (groupIds);

  const made = await inTransaction(pool, async (client) => {
    await client.query('SELECT id FROM users WHERE id = $1 FOR SHARE', [userId]);
    if (!(await mayInvite(client, userId, config))) {
      throw new InviteError(403, 'forbidden', 'You may not invite people');
    }
    if (!(await mayGiveAll(client, userId, ids, config))) {
      throw new InviteError(400, 'group_not_giveable', 'You may not give one of these groups');
    }
    const { rows: open } = await client.query(
      `SELECT count(*)::int AS n FROM invitations
        WHERE inviter_id = $1 AND revoked_at IS NULL AND use_count < max_uses AND expires_at > now()`,
      [userId],
    );
    if (open[0].n >= MAX_OPEN_PER_LEADER) {
      throw new InviteError(409, 'limit_reached', 'You have reached the limit of open invitations');
    }
    let rows;
    try {
      ({ rows } = await client.query(
        `INSERT INTO invitations (token_hash, purpose, inviter_id, max_uses, expires_at, form_id)
         VALUES ($1, $2, $3, $4, now() + make_interval(days => $5), $6)
         RETURNING id`,
        [hash, purpose, userId, maxUses, days, formHash],
      ));
    } catch (err) {
      const e = /** @type {{ code?: string, constraint?: string }} */ (err);
      if (e.code === '23505' && e.constraint === 'invitations_form_id_key') {
        throw new InviteError(409, 'duplicate_form', 'This form was already used');
      }
      throw err;
    }
    const invitationId = String(rows[0].id);
    await client.query(
      `INSERT INTO invitation_groups (invitation_id, group_id)
       SELECT $1, unnest($2::bigint[])`,
      [invitationId, ids],
    );
    await auditInvitation(client, input, {
      action: 'invitation_created',
      userId,
      invitationId,
      details: { group_ids: ids, max_uses: maxUses },
    });
    const { rows: names } = await client.query(
      'SELECT name FROM groups WHERE id = ANY($1::bigint[]) ORDER BY name',
      [ids],
    );
    return { invitationId, groups: names.map((r) => r.name) };
  });
  return { id: made.invitationId, token, purpose, groups: made.groups };
}

/**
 * The leader's invitations, newest first. Ended ones are listed for ENDED_KEEP_DAYS after they
 * ended (see ENDED_AT). The token is never selected.
 * @param {{ pool: import('pg').Pool, config: any }} deps
 * @param {string} userId
 */
export async function listInvitations({ pool, config }, userId) {
  requireEnabled(config.invites);
  const { rows } = await pool.query(
    `${INVITATION_SELECT}
      WHERE i.inviter_id = $1
        AND ${ENDED_AT} >= now() - make_interval(days => $2)
      GROUP BY i.id
      ORDER BY i.created_at DESC, i.id DESC`,
    [userId, ENDED_KEEP_DAYS],
  );
  return rows;
}

/**
 * One of the leader's invitations. Another leader's id, or a malformed one, is "not found".
 * @param {{ pool: import('pg').Pool, config: any }} deps
 * @param {string} userId
 * @param {string} id
 */
export async function getInvitation({ pool, config }, userId, id) {
  requireEnabled(config.invites);
  const { rows } = UUID.test(String(id))
    ? await pool.query(`${INVITATION_SELECT} WHERE i.id = $1 AND i.inviter_id = $2 GROUP BY i.id`, [
        id,
        userId,
      ])
    : { rows: [] };
  if (!rows[0]) throw new InviteError(404, 'not_found', 'Invitation not found');
  return rows[0];
}

/**
 * Revoke one of the leader's invitations. Final and idempotent: revoking a revoked invitation
 * changes nothing and writes no audit row. Revoking is not stopped by the feature being off, so a
 * link can still be closed.
 * @param {{ pool: import('pg').Pool, config?: any }} deps
 * @param {string} userId
 * @param {string} id
 * @param {{ ip?: string | null }} [options]
 * @returns {Promise<{ changed: boolean }>}
 */
export async function revokeInvitation({ pool }, userId, id, options = {}) {
  if (!UUID.test(String(id))) throw new InviteError(404, 'not_found', 'Invitation not found');
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query(
      'SELECT revoked_at FROM invitations WHERE id = $1 AND inviter_id = $2 FOR UPDATE',
      [id, userId],
    );
    if (!rows[0]) throw new InviteError(404, 'not_found', 'Invitation not found');
    if (rows[0].revoked_at) return { changed: false };
    await client.query('UPDATE invitations SET revoked_at = now() WHERE id = $1', [id]);
    await auditInvitation(client, options, {
      action: 'invitation_revoked',
      userId,
      invitationId: String(id),
      details: {},
    });
    return { changed: true };
  });
}

/**
 * Administrators see every invitation, newest first, paged by (created_at, id). The cursor carries
 * milliseconds (the JavaScript Date of the row), so the comparison and the order use the same
 * truncation: a row with sub-millisecond time must not be skipped by the next page. Ended ones are
 * listed until the cleanup job deletes them.
 * @param {import('pg').Pool} pool
 * @param {{ limit: number, after: { createdAt: string, id: string } | null }} page
 */
export async function listAllInvitations(pool, { limit, after }) {
  const { rows } = await pool.query(
    `${INVITATION_SELECT}
      WHERE ($1::timestamptz IS NULL
             OR (date_trunc('milliseconds', i.created_at), i.id) < ($1::timestamptz, $2::uuid))
      GROUP BY i.id
      ORDER BY date_trunc('milliseconds', i.created_at) DESC, i.id DESC
      LIMIT $3`,
    [after?.createdAt ?? null, after?.id ?? null, limit],
  );
  return rows;
}

/**
 * The restricted order: by sha256(seed || invitation id), after a hash (keyset). A listing's seed
 * makes the order differ per listing and per session.
 * @param {import('pg').Pool} pool
 * @param {{ limit: number, seed: string, after: string | null }} input
 */
export async function listInvitationsInOrder(pool, { limit, seed, after }) {
  const hashOf = "encode(sha256(convert_to($1::text || i.id::text, 'UTF8')), 'hex')";
  const { rows } = await pool.query(
    `${INVITATION_SELECT}
      WHERE ($2::text IS NULL OR ${hashOf} > $2::text)
      GROUP BY i.id
      ORDER BY ${hashOf} ASC
      LIMIT $3`,
    [seed, after, limit],
  );
  return rows;
}

/**
 * An administrator revokes any invitation. Idempotent, as the leader's revoke.
 * @param {import('pg').Pool} pool
 * @param {string} id
 * @returns {Promise<{ found: boolean, changed: boolean }>}
 */
export async function revokeAnyInvitation(pool, id) {
  if (!UUID.test(String(id))) return { found: false, changed: false };
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query(
      'SELECT revoked_at FROM invitations WHERE id = $1 FOR UPDATE',
      [id],
    );
    if (!rows[0]) return { found: false, changed: false };
    if (rows[0].revoked_at) return { found: true, changed: false };
    await client.query('UPDATE invitations SET revoked_at = now() WHERE id = $1', [id]);
    return { found: true, changed: true };
  });
}
