import { createHmac, randomBytes } from 'node:crypto';
import { GROUP_CLOSURE_SQL, isAccountUsable, revokeUserSessions } from './accounts.js';
import { audit } from './audit.js';
import { InviteError, listGiveableGroups, mayInvite } from './invitations.js';
import { dispatchAllBackchannelLogouts, sessionClientIds } from './oidc/backchannel.js';
import { deriveSubkey } from './oidc/keys.js';
import { storePasskey } from './passkeys.js';
import { enqueueSubjectEvent } from './subjects/events.js';
import { errorFields, logger } from './logger.js';

/**
 * Recovery and reactivation (docs/invitations-plan.md, phase 4). A leader who may invite people
 * with the same groups can (a) give a link to a person who has lost their passkey device, which
 * replaces that person's passkeys when it is used, and (b) reactivate a person disabled for
 * inactivity. Both need a fresh proof from the leader; the routes check that (src/web/invitations.js).
 *
 * The maker rule is one place: mayRecover. It runs when the link is made, again when it is opened,
 * and again when it is used, always against the leader who made it. A link is invalid when that
 * leader is gone or no longer may do it, so nothing already given out can outlive the right.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How long a recovery link lasts, by the database clock. */
export const RECOVERY_HOURS = 24;
/** Days after use or expiry before the cleanup job deletes a link (src/jobs/cleanup.js). */
export const RECOVERY_KEEP_DAYS = 1;

const DAY_MS = 86_400_000;

/**
 * @typedef {import('pg').Pool | import('pg').PoolClient} Db
 * @typedef {{
 *   id: string, account_type: string, email: string | null, status: string,
 *   activates_at: unknown, disables_at: unknown, inactive_disabled_at: unknown,
 *   joined_by_invite: boolean, pending_approval: boolean, is_admin: boolean,
 *   invited_by: string | null, group_ids: Array<string | number>, group_names: string[]
 * }} TargetRow
 */

/**
 * The stored form of a recovery token. Its own key, so a link of one kind never opens as another.
 * @param {{ keyEncryptionSecret: string }} config
 * @param {string} token
 */
export function recoveryTokenHash(config, token) {
  return createHmac('sha256', deriveSubkey(config.keyEncryptionSecret, 'recovery-token'))
    .update(token)
    .digest('hex');
}

/**
 * The target's own state. A person who joined by invitation, who is not an administrator, is not
 * waiting for approval and is not in the admin group. A recovery needs an account without an
 * address that is usable now; a reactivation needs one disabled for inactivity (which may have an
 * address). Pure: the caller loads the row.
 * @param {TargetRow} row
 * @param {{ reactivate: boolean }} kind
 */
export function targetEligible(row, { reactivate }) {
  if (row.account_type !== 'person' || !row.joined_by_invite) return false;
  if (row.is_admin || row.pending_approval || row.group_names.includes('admin')) return false;
  if (reactivate) return row.status === 'disabled' && row.inactive_disabled_at !== null;
  return row.email === null && isAccountUsable(/** @type {any} */ (row));
}

/**
 * The maker's side of the rule: the leader may give every effective group of the target. A target
 * with no groups can be handled only by the person who invited them.
 * @param {TargetRow} row
 * @param {string} leaderId
 * @param {Set<number>} giveable the groups the leader may give (listGiveableGroups)
 */
export function leaderMayGive(row, leaderId, giveable) {
  const ids = row.group_ids.map(Number);
  if (ids.length === 0) return row.invited_by !== null && String(row.invited_by) === leaderId;
  return ids.every((id) => giveable.has(id));
}

/**
 * The target's row with its effective groups (the closure, as loadUser).
 * @param {Db} db
 * @param {string} userId
 * @returns {Promise<TargetRow | null>}
 */
async function targetRow(db, userId) {
  const { rows } = await db.query(
    `${GROUP_CLOSURE_SQL}
     SELECT u.id, u.account_type, u.email, u.status, u.activates_at, u.disables_at,
            u.inactive_disabled_at, u.joined_by_invite, u.pending_approval, u.is_admin,
            u.invited_by,
            COALESCE(array_agg(DISTINCT g.id) FILTER (WHERE g.id IS NOT NULL), '{}') AS group_ids,
            COALESCE(array_agg(DISTINCT g.name) FILTER (WHERE g.id IS NOT NULL), '{}') AS group_names
       FROM users u
       LEFT JOIN user_effective_groups ueg ON ueg.user_id = u.id
       LEFT JOIN groups g ON g.id = ueg.group_id
      WHERE u.id = $1
      GROUP BY u.id`,
    [userId],
  );
  return rows[0] ?? null;
}

/**
 * May this leader recover (or reactivate, with `reactivate`) this account? The one maker rule:
 * the feature is on, the leader is a usable inviter, the target is eligible, and the leader may
 * give every group the target holds (or, with no groups, is the target's inviter).
 * @param {Db} db
 * @param {string} leaderId
 * @param {string} userId
 * @param {{ invites: any }} config
 * @param {{ reactivate?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export async function mayRecover(db, leaderId, userId, config, { reactivate = false } = {}) {
  if (config.invites?.enabled !== true) return false;
  if (!UUID.test(String(leaderId)) || !UUID.test(String(userId))) return false;
  if (String(leaderId) === String(userId)) return false;
  if (!(await mayInvite(db, leaderId, config))) return false;
  const row = await targetRow(db, userId);
  if (!row || !targetEligible(row, { reactivate })) return false;
  const giveable = new Set((await listGiveableGroups(db, leaderId, config)).map((g) => g.id));
  return leaderMayGive(row, String(leaderId), giveable);
}

/**
 * The people a leader may recover or reactivate, in one query plus the same rules. No address is
 * returned, and no sign-in time: a name, the group names, the join date and the state.
 * @param {{ pool: import('pg').Pool, config: any }} deps
 * @param {string} leaderId
 * @returns {Promise<{ id: string, name: string, groups: string[], createdAt: unknown, state: 'active' | 'inactive', action: 'recover' | 'reactivate' }[]>}
 */
export async function listRecoverablePeople({ pool, config }, leaderId) {
  if (config.invites?.enabled !== true) return [];
  if (!(await mayInvite(pool, leaderId, config))) return [];
  const giveable = new Set((await listGiveableGroups(pool, leaderId, config)).map((g) => g.id));
  const { rows } = await pool.query(
    `WITH RECURSIVE all_group_edges AS (
       SELECT source_group_id, implied_group_id FROM group_implications
       UNION
       SELECT age.source_group_id, gi.implied_group_id
         FROM all_group_edges age
         JOIN group_implications gi ON gi.source_group_id = age.implied_group_id
     ),
     candidates AS (
       SELECT u.id FROM users u
        WHERE u.account_type = 'person' AND u.joined_by_invite AND NOT u.is_admin
          AND NOT u.pending_approval AND u.id <> $1
          AND ((u.email IS NULL AND u.status = 'active')
               OR (u.status = 'disabled' AND u.inactive_disabled_at IS NOT NULL))
     ),
     effective AS (
       SELECT ug.user_id, ug.group_id FROM user_groups ug
        WHERE ug.user_id IN (SELECT id FROM candidates)
       UNION
       SELECT ug.user_id, age.implied_group_id
         FROM user_groups ug
         JOIN all_group_edges age ON age.source_group_id = ug.group_id
        WHERE ug.user_id IN (SELECT id FROM candidates)
     )
     SELECT u.id, u.display_name, u.account_type, u.email, u.status, u.activates_at,
            u.disables_at, u.inactive_disabled_at, u.joined_by_invite, u.pending_approval,
            u.is_admin, u.invited_by, u.created_at,
            greatest(coalesce(u.last_login_at, u.created_at), u.retention_from) AS activity_at,
            COALESCE(array_agg(DISTINCT g.id) FILTER (WHERE g.id IS NOT NULL), '{}') AS group_ids,
            COALESCE(array_agg(DISTINCT g.name) FILTER (WHERE g.id IS NOT NULL), '{}') AS group_names
       FROM candidates c
       JOIN users u ON u.id = c.id
       LEFT JOIN effective ef ON ef.user_id = u.id
       LEFT JOIN groups g ON g.id = ef.group_id
      GROUP BY u.id
      ORDER BY u.display_name, u.id`,
    [leaderId],
  );
  const out = [];
  const now = Date.now();
  const inactiveDays = config.invites.accountInactiveDays;
  const deleteDays = config.invites.accountDeleteDays;
  const warnDays = config.retention.inactiveUserWarnDays;
  for (const row of rows) {
    /** @type {'recover' | 'reactivate'} */
    const action = row.status === 'disabled' ? 'reactivate' : 'recover';
    const target = /** @type {TargetRow} */ (/** @type {unknown} */ (row));
    if (!targetEligible(target, { reactivate: action === 'reactivate' })) continue;
    if (!leaderMayGive(target, String(leaderId), giveable)) continue;
    // A note with a date, for a person without an address (see docs/invitations-plan.md, phase 5):
    // "ending soon" when the account is disabled within the warning window, and the deletion date
    // for one already disabled. The leader cannot see anything else about the inactivity rules.
    /** @type {{ key: string, date: Date } | null} */
    let note = null;
    if (action === 'reactivate' && deleteDays >= 1) {
      const date = new Date(new Date(row.inactive_disabled_at).getTime() + deleteDays * DAY_MS);
      note = { key: 'people_deleted_on', date };
    } else if (action === 'recover' && inactiveDays > 0 && row.email === null) {
      const disableOn = new Date(new Date(row.activity_at).getTime() + inactiveDays * DAY_MS);
      if (disableOn.getTime() - now <= warnDays * DAY_MS) {
        note = { key: 'people_ending_soon', date: disableOn };
      }
    }
    out.push({
      id: String(row.id),
      name: row.display_name,
      groups: row.group_names,
      createdAt: row.created_at,
      state: /** @type {'active' | 'inactive'} */ (action === 'reactivate' ? 'inactive' : 'active'),
      action,
      note,
    });
  }
  return out;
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

/** @param {{ invites?: { enabled?: boolean } }} config */
function requireEnabled(config) {
  if (config.invites?.enabled !== true) {
    throw new InviteError(404, 'feature_disabled', 'Invitations are not enabled');
  }
}

/**
 * Make a recovery link for one of the people the leader may recover. The person's row is locked,
 * the maker rule is checked inside that transaction, the person's earlier unused links are
 * deleted, and the new one is stored by its HMAC. The token is returned once and never stored.
 * @param {{ pool: import('pg').Pool, config: any }} deps
 * @param {string} leaderId
 * @param {string} userId
 * @param {{ ip?: string | null }} [options]
 * @returns {Promise<{ id: string, token: string, expiresAt: unknown }>}
 */
export async function createRecoveryLink({ pool, config }, leaderId, userId, { ip = null } = {}) {
  requireEnabled(config);
  if (!UUID.test(String(userId))) throw new InviteError(404, 'not_found', 'Person not found');
  return inTransaction(pool, async (client) => {
    const { rows: locked } = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [
      userId,
    ]);
    if (!locked[0]) throw new InviteError(404, 'not_found', 'Person not found');
    if (!(await mayRecover(client, leaderId, userId, config))) {
      throw new InviteError(403, 'forbidden', 'You may not recover this account');
    }
    await client.query('DELETE FROM recovery_links WHERE user_id = $1 AND used_at IS NULL', [
      userId,
    ]);
    const token = randomBytes(32).toString('base64url');
    const { rows } = await client.query(
      `INSERT INTO recovery_links (token_hash, user_id, created_by, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(hours => $4))
       RETURNING id, expires_at`,
      [recoveryTokenHash(config, token), userId, leaderId, RECOVERY_HOURS],
    );
    const id = String(rows[0].id);
    await audit(client, {
      actorUserId: leaderId,
      action: 'recovery_link_created',
      targetType: 'user',
      targetId: String(userId),
      ip,
      details: { recovery_link_id: id },
    });
    return { id, token, expiresAt: rows[0].expires_at };
  });
}

/**
 * The open link for a token, with the person it is for, or null. Open means: not used, not
 * expired (database clock), its leader still exists and may still recover this person. Every
 * other case is null, with no reason, so the page is the same for all of them.
 * @param {Db} db
 * @param {{ keyEncryptionSecret: string, invites: any }} config
 * @param {string} token
 * @returns {Promise<{ id: string, userId: string, name: string | null } | null>}
 */
export async function findOpenRecoveryLink(db, config, token) {
  const { rows } = await db.query(
    `SELECT l.id, l.user_id, l.created_by, u.display_name
       FROM recovery_links l
       JOIN users u ON u.id = l.user_id
      WHERE l.token_hash = $1 AND l.used_at IS NULL AND l.expires_at > now()`,
    [recoveryTokenHash(config, token)],
  );
  const link = rows[0];
  if (!link || !link.created_by) return null;
  if (!(await mayRecover(db, String(link.created_by), String(link.user_id), config))) return null;
  return {
    id: String(link.id),
    userId: String(link.user_id),
    name: link.display_name ?? null,
  };
}

/**
 * Use a recovery link with a checked passkey (checkRegistration, purpose 'recover'). One
 * transaction: the person's row is locked, then the link; the link must still be open and its
 * leader must still may recover the person. Then the link is marked used, the person's passkeys
 * and their pending challenges are deleted, the new passkey is stored, every session of the
 * person and their agents is revoked, and their sessions_valid_from is set from the app clock, so an
 * account cookie from before is refused. The back-channel logouts go out after the commit (endRecoveredSessions).
 *
 * Two people using one link: the second waits for the first's lock, then finds the link used and
 * gets `invalid`. A failed passkey never reaches this function, so it uses nothing.
 * @param {{ pool: import('pg').Pool, config: any }} deps
 * @param {{ token: string, linkId: string, userId: string, check: import('./passkeys.js').PasskeyCheck, ip?: string | null }} input
 * @returns {Promise<{ ok: true, ended: { userId: string, clientIds: string[] }[] } | { ok: false, reason: 'invalid' | 'exists' }>}
 */
export async function useRecoveryLink({ pool, config }, input) {
  const { token, linkId, userId, check, ip = null } = input;
  // The app clock, not the database's: an account cookie is compared with this value in the app
  // (sessionAccount), so both must come from the same clock or a fast database refuses new cookies.
  const usedAt = new Date();
  try {
    return await inTransaction(pool, async (client) => {
      const { rows: seen } = await client.query(
        'SELECT user_id FROM recovery_links WHERE token_hash = $1 AND id = $2',
        [recoveryTokenHash(config, token), linkId],
      );
      if (!seen[0] || String(seen[0].user_id) !== String(userId)) {
        return { ok: false, reason: 'invalid' };
      }
      // Lock order is the person, then the link, as in decideJoin: a leader making a new link
      // locks the person first too, so the two cannot wait on each other.
      await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
      const { rows } = await client.query(
        `SELECT id, created_by FROM recovery_links
          WHERE id = $1 AND user_id = $2 AND used_at IS NULL AND expires_at > now()
            FOR UPDATE`,
        [linkId, userId],
      );
      const link = rows[0];
      if (!link || !link.created_by) return { ok: false, reason: 'invalid' };
      if (!(await mayRecover(client, String(link.created_by), String(userId), config))) {
        return { ok: false, reason: 'invalid' };
      }

      const { rows: agents } = await client.query(
        `SELECT id FROM users WHERE owner_user_id = $1 AND account_type = 'agent' ORDER BY id`,
        [userId],
      );
      const accountIds = [String(userId), ...agents.map((a) => String(a.id))];
      // The client ids are read before the sessions go, so the logouts can still be sent.
      const ended = [];
      for (const id of accountIds) {
        ended.push({ userId: id, clientIds: await sessionClientIds(client, id) });
        await revokeUserSessions(client, id);
      }

      await client.query('UPDATE recovery_links SET used_at = now() WHERE id = $1', [linkId]);
      await client.query('DELETE FROM passkey_challenges WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM passkeys WHERE user_id = $1', [userId]);
      await storePasskey(client, userId, check, config.passkeys.rpId);
      await client.query('UPDATE users SET sessions_valid_from = $2 WHERE id = ANY($1::uuid[])', [
        accountIds,
        usedAt,
      ]);
      await audit(client, {
        actorUserId: userId,
        action: 'recovery_link_used',
        targetType: 'user',
        targetId: String(userId),
        ip,
        details: { recovery_link_id: String(linkId) },
      });
      return { ok: true, ended };
    });
  } catch (err) {
    const e = /** @type {{ code?: string, constraint?: string }} */ (err);
    if (e.code === '23505' && e.constraint === 'passkeys_credential_id_key') {
      return { ok: false, reason: 'exists' };
    }
    throw err;
  }
}

/**
 * Back-channel logouts for the sessions that useRecoveryLink ended. They run after the commit, so
 * a failure here cannot undo the recovery; each failure is logged and the rest still go out.
 * @param {{ pool: import('pg').Pool, config: any, getProvider?: () => any }} deps
 * @param {{ userId: string, clientIds: string[] }[]} ended
 */
export async function endRecoveredSessions({ pool, config, getProvider }, ended) {
  for (const { userId, clientIds } of ended) {
    try {
      await dispatchAllBackchannelLogouts({
        config,
        pool,
        getProvider,
        userId,
        reason: 'account_recovered',
        clientIds,
        revoke: false,
      });
    } catch (err) {
      logger.warn({ err: errorFields(err), userId }, 'backchannel logout failed after recovery');
    }
  }
}

/**
 * Reactivate a person disabled for inactivity. The same maker rule as a recovery, with the
 * reactivation target (disabled, inactive_disabled_at set; an address is allowed). The account
 * becomes active, the marker is cleared, retention_from is set, and user.enabled is queued as an
 * approval does.
 * @param {{ pool: import('pg').Pool, config: any }} deps
 * @param {string} leaderId
 * @param {string} userId
 * @param {{ ip?: string | null }} [options]
 */
export async function reactivateAccount({ pool, config }, leaderId, userId, { ip = null } = {}) {
  requireEnabled(config);
  if (!UUID.test(String(userId))) throw new InviteError(404, 'not_found', 'Person not found');
  return inTransaction(pool, async (client) => {
    const { rows: locked } = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [
      userId,
    ]);
    if (!locked[0]) throw new InviteError(404, 'not_found', 'Person not found');
    if (!(await mayRecover(client, leaderId, userId, config, { reactivate: true }))) {
      throw new InviteError(403, 'forbidden', 'You may not reactivate this account');
    }
    await client.query(
      `UPDATE users
          SET status = 'active', disabled_at = NULL, inactive_disabled_at = NULL,
              retention_from = now()
        WHERE id = $1`,
      [userId],
    );
    await enqueueSubjectEvent(client, 'user.enabled', userId, 'admin');
    await audit(client, {
      actorUserId: leaderId,
      action: 'user_reactivated',
      targetType: 'user',
      targetId: String(userId),
      ip,
      details: {},
    });
    return { state: 'active' };
  });
}
