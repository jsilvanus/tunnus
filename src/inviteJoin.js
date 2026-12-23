import { deleteUserAccount, isAccountUsable, loadUser } from './accounts.js';
import { audit } from './audit.js';
import {
  InviteError,
  listGiveableGroups,
  mayGiveAll,
  mayInvite,
  tokenHash,
} from './invitations.js';
import { enqueueSubjectEvent } from './subjects/events.js';
import { storePasskey } from './passkeys.js';

/**
 * Joining by invitation (docs/invitations-plan.md, phase 3): a new account with a passkey, an
 * existing person who uses a link, and a leader who approves or rejects a join by name. Every
 * change of one join is one transaction, so a failure leaves nothing behind.
 *
 * A link for one person (max_uses = 1) gives its groups at once. A link for several people makes
 * each join wait for approval. Every join counts as one use of the link, also a pending or a
 * rejected one: a link cannot be spent again by the same leader's rejection.
 */

const DAY_MS = 86_400_000;
const BATCH_SIZE = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @typedef {import('pg').Pool | import('pg').PoolClient} Db
 * @typedef {{ pool: import('pg').Pool, config: any }} Deps
 * @typedef {{ id: string, inviterId: string, purpose: string, maxUses: number, useCount: number, expiresAt: unknown, groups: { id: number, name: string, description: string }[] }} OpenInvitation
 */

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

/**
 * The link as a visitor may use it, or null. Open means: not revoked, not expired, not used up,
 * the inviter is a usable person who still may invite and still may give every group, and at
 * least one group is left. Anything else is null, with no reason for the caller.
 *
 * With `lock`, the row is locked (FOR UPDATE). The WHERE clause is checked again after a
 * concurrent transaction commits, so the second of two people taking the last use gets null.
 * @param {Db} db
 * @param {any} config
 * @param {string} token
 * @param {{ lock?: boolean }} [options]
 * @returns {Promise<OpenInvitation | null>}
 */
export async function findOpenInvitation(db, config, token, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT id, inviter_id, purpose, max_uses, use_count, expires_at
       FROM invitations
      WHERE token_hash = $1
        AND revoked_at IS NULL
        AND expires_at > now()
        AND use_count < max_uses
      ${lock ? 'FOR UPDATE' : ''}`,
    [tokenHash(config, token)],
  );
  const inv = rows[0];
  if (!inv) return null;
  const { rows: groups } = await db.query(
    `SELECT g.id, g.name, g.description
       FROM invitation_groups ig JOIN groups g ON g.id = ig.group_id
      WHERE ig.invitation_id = $1
      ORDER BY g.name`,
    [inv.id],
  );
  if (groups.length === 0) return null;
  const groupIds = groups.map((g) => Number(g.id));
  if (!(await mayInvite(db, inv.inviter_id, config))) return null;
  if (!(await mayGiveAll(db, inv.inviter_id, groupIds, config))) return null;
  return {
    id: String(inv.id),
    inviterId: String(inv.inviter_id),
    purpose: inv.purpose,
    maxUses: Number(inv.max_uses),
    useCount: Number(inv.use_count),
    expiresAt: inv.expires_at,
    groups: groups.map((g) => ({
      id: Number(g.id),
      name: g.name,
      description: g.description,
    })),
  };
}

/**
 * Give groups to a user, recording who gave them. Groups the user already has stay as they are.
 * @param {Db} db
 * @param {string} userId
 * @param {number[]} groupIds
 * @param {string} grantedBy
 */
async function grantGroups(db, userId, groupIds, grantedBy) {
  if (groupIds.length === 0) return;
  await db.query(
    `INSERT INTO user_groups (user_id, group_id, granted_by)
     SELECT $1, g, $3 FROM unnest($2::bigint[]) AS g
     ON CONFLICT (user_id, group_id) DO NOTHING`,
    [userId, groupIds, grantedBy],
  );
}

/**
 * Record one join event. Ids only: never the name, the address, the purpose or the token.
 * @param {Db} db
 * @param {{ ip?: string | null }} options
 * @param {{ actorUserId: string | null, action: string, invitationId: string, details: Record<string, unknown> }} event
 */
const auditJoin = (db, { ip = null }, { actorUserId, action, invitationId, details }) =>
  audit(db, {
    actorUserId,
    action,
    targetType: 'invitation',
    targetId: invitationId,
    ip,
    details: { invitation_id: invitationId, ...details },
  });

/**
 * Make a new account for a person who has just registered a passkey on the invitation page.
 *
 * The caller has checked the passkey answer (checkRegistration) before this runs, so nothing here
 * can fail because of the browser. One transaction: lock the link, re-check it is open, count the
 * use, insert the user, insert the join and the groups, store the passkey, audit. The user id and
 * the user handle come from the sealed cookie. `reason` 'used' means the id already exists (the
 * same cookie again); 'taken' is the same for a user handle clash; 'exists' is a credential the
 * database already has.
 * @param {Deps} deps
 * @param {{ token: string, userId: string, handle: string, name: string, check: import('./passkeys.js').PasskeyCheck, minAge: number | null, ip?: string | null }} input
 * @returns {Promise<{ ok: true, state: 'approved' | 'pending', invitationId: string } | { ok: false, reason: 'invalid' | 'used' | 'exists' }>}
 */
export async function joinWithPasskey({ pool, config }, input) {
  const { token, userId, handle, name, check, minAge, ip = null } = input;
  try {
    return await inTransaction(pool, async (client) => {
      const inv = await findOpenInvitation(client, config, token, { lock: true });
      if (!inv) return { ok: false, reason: 'invalid' };
      const approved = inv.maxUses === 1;
      const state = approved ? 'approved' : 'pending';

      await client.query('UPDATE invitations SET use_count = use_count + 1 WHERE id = $1', [
        inv.id,
      ]);
      await client.query(
        `INSERT INTO users
           (id, email, display_name, status, pending_approval, joined_by_invite, invited_by,
            last_login_at, passkey_user_handle)
         VALUES ($1, NULL, $2, $3, $4, true, $5, now(), $6)`,
        [userId, name, approved ? 'active' : 'disabled', !approved, inv.inviterId, handle],
      );
      if (approved) {
        await grantGroups(
          client,
          userId,
          inv.groups.map((g) => g.id),
          inv.inviterId,
        );
      }
      await storePasskey(client, userId, check, config.passkeys.rpId);
      await client.query(
        `INSERT INTO invitation_joins (invitation_id, user_id, state, decided_at)
         VALUES ($1, $2, $3, CASE WHEN $3 = 'approved' THEN now() END)`,
        [inv.id, userId, state],
      );
      await auditJoin(
        client,
        { ip },
        {
          actorUserId: userId,
          action: 'invitation_joined',
          invitationId: inv.id,
          details: {
            user_id: userId,
            state,
            ...(minAge ? { min_age: minAge } : {}),
          },
        },
      );
      return { ok: true, state, invitationId: inv.id };
    });
  } catch (err) {
    const e = /** @type {{ code?: string, constraint?: string }} */ (err);
    if (e.code === '23505') {
      if (e.constraint === 'passkeys_credential_id_key') return { ok: false, reason: 'exists' };
      // The primary key of users is the sealed cookie's user id: the same cookie used before.
      return { ok: false, reason: 'used' };
    }
    throw err;
  }
}

/**
 * A person who is already an account joins through a link. The account is not changed, except
 * that a link for one person grants the groups it is missing. A join that exists already is not a
 * new use: the caller is told so. The account must be a usable person.
 *
 * `joined_by_invite` and `invited_by` do not change, and the account never becomes pending.
 * @param {Deps} deps
 * @param {string} userId
 * @param {string} token
 * @param {{ ip?: string | null }} [options]
 * @returns {Promise<{ ok: true, state: 'approved' | 'pending', already: boolean } | { ok: false, reason: 'invalid' | 'unusable' }>}
 */
export async function joinExisting({ pool, config }, userId, token, { ip = null } = {}) {
  return inTransaction(pool, async (client) => {
    // Lock the link before looking for a join. Two posts by one person then run one after the
    // other: the second sees the first's join and answers "already", not a unique-key error. The
    // join is looked for before the open check, because the first post may have taken the last use.
    const { rows: locked } = await client.query(
      'SELECT id FROM invitations WHERE token_hash = $1 FOR UPDATE',
      [tokenHash(config, token)],
    );
    if (!locked[0]) return { ok: false, reason: 'invalid' };
    const { rows: prior } = await client.query(
      'SELECT state FROM invitation_joins WHERE invitation_id = $1 AND user_id = $2',
      [locked[0].id, userId],
    );
    if (prior[0]) {
      return { ok: true, state: prior[0].state, already: true };
    }
    const user = await loadUser(client, userId);
    if (!user || user.account_type !== 'person' || !isAccountUsable(user)) {
      return { ok: false, reason: 'unusable' };
    }
    const inv = await findOpenInvitation(client, config, token, { lock: true });
    if (!inv) return { ok: false, reason: 'invalid' };

    const approved = inv.maxUses === 1;
    const state = approved ? 'approved' : 'pending';
    await client.query('UPDATE invitations SET use_count = use_count + 1 WHERE id = $1', [inv.id]);
    if (approved) {
      await grantGroups(
        client,
        userId,
        inv.groups.map((g) => g.id),
        inv.inviterId,
      );
    }
    await client.query(
      `INSERT INTO invitation_joins (invitation_id, user_id, state, decided_at)
       VALUES ($1, $2, $3, CASE WHEN $3 = 'approved' THEN now() END)`,
      [inv.id, userId, state],
    );
    await auditJoin(
      client,
      { ip },
      {
        actorUserId: userId,
        action: 'invitation_joined',
        invitationId: inv.id,
        details: { user_id: userId, state, existing: true },
      },
    );
    return { ok: true, state, already: false };
  });
}

/**
 * Approve or reject a pending join. The leader must be a usable person who may invite and may
 * give every group of the link, checked again now, whoever made the link. A link that has expired
 * or been revoked can still have its pending joins decided.
 *
 * Approve: the groups are given (granted by the leader). A pending account is made active, its
 * pending flag cleared, and a user.enabled event queued.
 * Reject: a pending account is deleted (deleteUserAccount, reason 'admin'); an existing account
 * keeps everything and only its join row goes. The link's use stays counted.
 * @param {Deps} deps
 * @param {string} leaderId
 * @param {string} joinId
 * @param {'approve' | 'reject'} decision
 * @param {{ ip?: string | null }} [options]
 * @returns {Promise<{ state: 'approved' | 'rejected' }>}
 */
async function decideJoin({ pool, config }, leaderId, joinId, decision, { ip = null } = {}) {
  if (!UUID.test(String(joinId))) throw new InviteError(404, 'not_found', 'Join not found');
  return inTransaction(pool, async (client) => {
    // Lock order is user, then join. Deleting an account (deleteStalePending, admin deletion)
    // locks the user and cascades to its joins, so locking the join first could deadlock with it.
    // The join is read without a lock only to find its user; it is locked and read again after.
    const { rows: seen } = await client.query(
      'SELECT user_id FROM invitation_joins WHERE id = $1',
      [joinId],
    );
    if (!seen[0]) throw new InviteError(404, 'not_found', 'Join not found');
    const { rows: acct } = await client.query(
      'SELECT pending_approval FROM users WHERE id = $1 FOR UPDATE',
      [seen[0].user_id],
    );
    const { rows } = await client.query(
      `SELECT j.id, j.state, j.user_id, j.invitation_id
         FROM invitation_joins j
        WHERE j.id = $1
          FOR UPDATE`,
      [joinId],
    );
    const join = rows[0];
    // Gone, or its account was removed while we waited: the same answer as an unknown join.
    if (!join || String(join.user_id) !== String(seen[0].user_id)) {
      throw new InviteError(404, 'not_found', 'Join not found');
    }

    const { rows: groupRows } = await client.query(
      'SELECT group_id FROM invitation_groups WHERE invitation_id = $1',
      [join.invitation_id],
    );
    const groupIds = groupRows.map((r) => Number(r.group_id));
    if (
      !(await mayInvite(client, leaderId, config)) ||
      !(await mayGiveAll(client, leaderId, groupIds, config))
    ) {
      throw new InviteError(403, 'forbidden', 'You may not decide this join');
    }
    if (join.state !== 'pending') {
      throw new InviteError(409, 'not_pending', 'This join was already decided');
    }

    const invitationId = String(join.invitation_id);
    const userId = String(join.user_id);
    const pendingAccount = Boolean(acct[0]?.pending_approval);

    if (decision === 'approve') {
      if (pendingAccount) {
        await client.query(
          `UPDATE users SET status = 'active', pending_approval = false, disabled_at = NULL
            WHERE id = $1`,
          [userId],
        );
        await enqueueSubjectEvent(client, 'user.enabled', userId, 'admin');
      }
      await grantGroups(client, userId, groupIds, leaderId);
      await client.query(
        `UPDATE invitation_joins
            SET state = 'approved', decided_by = $2, decided_at = now()
          WHERE id = $1`,
        [join.id, leaderId],
      );
      await auditJoin(
        client,
        { ip },
        {
          actorUserId: leaderId,
          action: 'invitation_join_approved',
          invitationId,
          details: { join_id: String(join.id), user_id: userId },
        },
      );
      return { state: 'approved' };
    }

    if (pendingAccount) {
      await deleteUserAccount(client, userId, { reason: 'admin' });
    } else {
      await client.query('DELETE FROM invitation_joins WHERE id = $1', [join.id]);
    }
    await auditJoin(
      client,
      { ip },
      {
        actorUserId: leaderId,
        action: 'invitation_join_rejected',
        invitationId,
        details: { join_id: String(join.id), user_id: userId, account_deleted: pendingAccount },
      },
    );
    return { state: 'rejected' };
  });
}

/**
 * Approve a pending join (see decideJoin).
 * @param {Deps} deps
 * @param {string} leaderId
 * @param {string} joinId
 * @param {{ ip?: string | null }} [options]
 */
export const approveJoin = (deps, leaderId, joinId, options) =>
  decideJoin(deps, leaderId, joinId, 'approve', options);

/**
 * Reject a pending join (see decideJoin).
 * @param {Deps} deps
 * @param {string} leaderId
 * @param {string} joinId
 * @param {{ ip?: string | null }} [options]
 */
export const rejectJoin = (deps, leaderId, joinId, options) =>
  decideJoin(deps, leaderId, joinId, 'reject', options);

/**
 * The pending joins a leader may decide, newest first: those of the links they made, and of other
 * links whose every group they may give. Names only, never an address. The link's purpose is
 * included so a leader can tell the joins apart.
 * @param {Deps} deps
 * @param {string} leaderId
 * @returns {Promise<{ id: string, userId: string, name: string, purpose: string, invitationId: string, createdAt: unknown, ownLink: boolean }[]>}
 */
export async function listPendingJoinsFor({ pool, config }, leaderId) {
  if (!(await mayInvite(pool, leaderId, config))) return [];
  const giveable = new Set((await listGiveableGroups(pool, leaderId, config)).map((g) => g.id));
  const { rows } = await pool.query(
    `SELECT j.id, j.user_id, u.display_name, i.purpose, i.id AS invitation_id,
            i.inviter_id, j.created_at,
            array_agg(ig.group_id) AS group_ids
       FROM invitation_joins j
       JOIN invitations i ON i.id = j.invitation_id
       JOIN users u ON u.id = j.user_id
       JOIN invitation_groups ig ON ig.invitation_id = i.id
      WHERE j.state = 'pending'
      GROUP BY j.id, u.display_name, i.id
      ORDER BY j.created_at DESC, j.id DESC
      LIMIT 500`,
  );
  const out = [];
  for (const r of rows) {
    const ids = r.group_ids.map((/** @type {any} */ g) => Number(g));
    if (!ids.every((/** @type {number} */ id) => giveable.has(id))) continue;
    out.push({
      id: String(r.id),
      userId: String(r.user_id),
      name: r.display_name,
      purpose: r.purpose,
      invitationId: String(r.invitation_id),
      createdAt: r.created_at,
      ownLink: String(r.inviter_id) === leaderId,
    });
  }
  return out;
}

/**
 * The people who joined one of a leader's links, oldest first. Approved joins are members; pending
 * ones are listed by the page separately.
 * @param {Deps} deps
 * @param {string} leaderId
 * @param {string} invitationId
 */
export async function membersOfInvitation({ pool }, leaderId, invitationId) {
  const { rows } = await pool.query(
    `SELECT j.id, j.state, j.created_at, u.display_name
       FROM invitation_joins j
       JOIN invitations i ON i.id = j.invitation_id
       JOIN users u ON u.id = j.user_id
      WHERE i.id = $1 AND i.inviter_id = $2
      ORDER BY j.created_at, j.id`,
    [invitationId, leaderId],
  );
  return rows;
}

/**
 * Remove stale pending joins (docs/invitations-plan.md, cleanup). An account that has waited for
 * approval longer than `pendingDays` (by its created_at) is deleted with reason 'inactive', and
 * a pending join of an existing account that old is deleted. Runs whether or not invitations are on.
 * @param {import('pg').Pool} pool
 * @param {Date} now
 * @param {{ invites: { pendingDays: number } }} config
 * @returns {Promise<{ accounts: number, joins: number }>}
 */
export async function deleteStalePending(pool, now, config) {
  const cutoff = new Date(now.getTime() - config.invites.pendingDays * DAY_MS);
  let accounts = 0;
  for (;;) {
    const { rows } = await pool.query(
      `SELECT id FROM users
        WHERE pending_approval AND created_at < $1
        ORDER BY id LIMIT $2`,
      [cutoff, BATCH_SIZE],
    );
    let round = 0;
    for (const row of rows) {
      const removed = await inTransaction(pool, async (client) => {
        const { rows: locked } = await client.query(
          'SELECT id FROM users WHERE id = $1 AND pending_approval AND created_at < $2 FOR UPDATE',
          [row.id, cutoff],
        );
        if (!locked[0]) return false;
        if ((await deleteUserAccount(client, row.id, { reason: 'inactive' })) !== 1) return false;
        await audit(client, {
          action: 'user.deleted_inactive',
          targetType: 'user',
          targetId: String(row.id),
          details: { reason: 'pending_expired' },
        });
        return true;
      });
      if (removed) round++;
    }
    accounts += round;
    if (rows.length < BATCH_SIZE || round === 0) break;
  }

  let joins = 0;
  for (;;) {
    const { rows } = await pool.query(
      `DELETE FROM invitation_joins WHERE id IN (
         SELECT j.id FROM invitation_joins j JOIN users u ON u.id = j.user_id
          WHERE j.state = 'pending' AND j.created_at < $1 AND NOT u.pending_approval
          LIMIT $2)
       RETURNING id, invitation_id`,
      [cutoff, BATCH_SIZE],
    );
    for (const row of rows) {
      await audit(pool, {
        action: 'invitation_join_expired',
        targetType: 'invitation',
        targetId: String(row.invitation_id),
        details: { join_id: String(row.id) },
      });
    }
    joins += rows.length;
    if (rows.length < BATCH_SIZE) break;
  }
  return { accounts, joins };
}
