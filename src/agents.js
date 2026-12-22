import { randomUUID } from 'node:crypto';
import {
  deleteUserAccount,
  effectiveGroupsOf,
  isAccountActive,
  loadAgentGroups,
  revokeUserSessions,
} from './accounts.js';
import { AGENT_EMAIL_SUFFIX, agentAddressOf, isGroupAllowedForAgents } from './agentRules.js';
import { BACKCHANNEL_CONCURRENCY, dispatchAllBackchannelLogouts } from './oidc/backchannel.js';
import { forEachLimit } from './concurrency.js';
import { enqueueSubjectEvent } from './subjects/events.js';

export { isGroupAllowedForAgents, isReservedAgentEmail } from './agentRules.js';

/**
 * Agent accounts for their owners (docs/agent-accounts-plan.md, phase 1). Every function takes
 * `deps` ({ pool, config, getProvider }) first, then the owner's id. Every query is scoped to
 * `owner_user_id = ownerId AND account_type = 'agent'`, so another person's agent, or an unknown
 * id, gives the same "not found" result.
 */

/** Longest name an agent can have. */
export const AGENT_NAME_MAX = 100;
/** Most groups one request may set for an agent. */
const MAX_GROUPS_PER_REQUEST = 100;

const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An error with the HTTP status the owner's pages (phase 3) will show.
 */
export class AgentError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   */
  constructor(status, code, message) {
    super(message);
    this.name = 'AgentError';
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

/** @param {unknown} name */
function cleanName(name) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed.length < 1 || trimmed.length > AGENT_NAME_MAX) {
    throw new AgentError(
      400,
      'invalid_request',
      `Agent name must be 1 to ${AGENT_NAME_MAX} characters`,
    );
  }
  return trimmed;
}

/**
 * The agent, when it belongs to the owner. Anything else is "not found".
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {string} ownerId
 * @param {string} agentId
 * @param {{ lock?: boolean }} [options]
 */
export async function findOwnAgent(db, ownerId, agentId, { lock = false } = {}) {
  const found = UUID.test(String(agentId));
  const { rows } = found
    ? await db.query(
        `SELECT id, display_name, email, status, disables_at, disabled_at, created_at, admin_locked
           FROM users
          WHERE id = $1 AND owner_user_id = $2 AND account_type = 'agent'
          ${lock ? 'FOR UPDATE' : ''}`,
        [agentId, ownerId],
      )
    : { rows: [] };
  if (!rows[0]) throw new AgentError(404, 'not_found', 'Agent not found');
  return rows[0];
}

/**
 * End every session and token of an agent, with back-channel logout to the clients that have one.
 * Call it before the rows that describe the agent's access are changed or deleted.
 * @param {{ pool: import('pg').Pool, config: any, getProvider?: () => any }} deps
 * @param {string} agentId
 * @param {string} reason sent to the clients as the mcp-revoke reason
 */
async function endAgentSessions({ pool, config, getProvider }, agentId, reason) {
  await dispatchAllBackchannelLogouts({ config, pool, getProvider, userId: agentId, reason });
}

/**
 * An agent an administrator disabled can only be enabled again by an administrator.
 * @param {{ admin_locked?: boolean }} agent
 */
function refuseIfAdminLocked(agent) {
  if (agent.admin_locked) {
    throw new AgentError(
      403,
      'admin_locked',
      'An administrator has disabled this agent. Ask an administrator to enable it.',
    );
  }
}

/**
 * May this account own agents? The one rule used by the owner's pages and by createAgent: the
 * account is a person, that person is active, and (when AGENT_OWNER_GROUPS is set) holds one of
 * those groups. Returns null when the owner may, otherwise the AgentError to show.
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {string} ownerId
 * @param {{ config: any, now?: Date }} options
 * @returns {Promise<AgentError | null>}
 */
export async function mayOwnAgents(db, ownerId, { config, now = new Date() }) {
  const { rows } = await db.query(
    'SELECT id, account_type, status, activates_at, disables_at FROM users WHERE id = $1',
    [ownerId],
  );
  const owner = rows[0];
  if (!owner) return new AgentError(404, 'not_found', 'Owner not found');
  if (owner.account_type !== 'person') {
    return new AgentError(403, 'forbidden', 'Only a person can own an agent');
  }
  if (!isAccountActive(owner, now)) {
    return new AgentError(403, 'owner_inactive', 'The owner account is not active');
  }
  const ownerGroups = config.agents.ownerGroups;
  if (ownerGroups.length > 0) {
    const held = (await effectiveGroupsOf(db, ownerId)).map((g) => g.name);
    if (!held.some((name) => ownerGroups.includes(name))) {
      return new AgentError(403, 'forbidden', 'The owner may not create agents');
    }
  }
  return null;
}

/**
 * The groups named by `names`, each checked against what the owner effectively holds (implications
 * included) and what agents may hold. Throws AgentError on the first one that fails.
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {string} ownerId
 * @param {string[]} names
 * @returns {Promise<{ id: string, name: string, agents_allowed: boolean | null }[]>}
 */
async function heldAgentGroups(db, ownerId, names) {
  const held = new Map((await effectiveGroupsOf(db, ownerId)).map((g) => [g.name, g]));
  /** @type {{ id: string, name: string, agents_allowed: boolean | null }[]} */
  const groups = [];
  for (const name of names) {
    const group = held.get(name);
    if (!group) throw new AgentError(400, 'group_not_held', 'The owner does not hold this group');
    if (!isGroupAllowedForAgents(name, group.agents_allowed)) {
      throw new AgentError(400, 'group_not_allowed', 'Agents may not hold this group');
    }
    groups.push(group);
  }
  return groups;
}

/**
 * Checks the shape of a list of group names from a request.
 * @param {unknown} groupNames
 * @returns {string[]}
 */
function cleanGroupNames(groupNames) {
  if (
    !Array.isArray(groupNames) ||
    groupNames.length > MAX_GROUPS_PER_REQUEST ||
    !groupNames.every((g) => typeof g === 'string' && g.length > 0)
  ) {
    throw new AgentError(400, 'invalid_request', 'groups must be a list of group names');
  }
  return [...new Set(groupNames)];
}

/**
 * Create an agent for a person. The owner row is locked, so the per-owner limit and the owner's
 * status are checked against a consistent state. The agent starts active and expires after
 * AGENT_DEFAULT_DAYS. Its id and placeholder address are generated together. `groups` (names, none
 * by default) are picked in the same transaction, with the same checks as setAgentGroups.
 * @param {{ pool: import('pg').Pool, config: any }} deps
 * @param {string} ownerId
 * @param {string} name
 * @param {{ now?: Date, groups?: unknown }} [options]
 */
export async function createAgent(
  { pool, config },
  ownerId,
  name,
  { now = new Date(), groups = [] } = {},
) {
  if (!config.agents.enabled)
    throw new AgentError(404, 'feature_disabled', 'Agent accounts are not enabled');
  const agentName = cleanName(name);
  const wanted = cleanGroupNames(groups);
  const id = randomUUID();
  const disablesAt = new Date(now.getTime() + config.agents.defaultDays * DAY_MS);
  /** @type {string[]} */
  let pickedNames = [];
  await inTransaction(pool, async (client) => {
    const { rows } = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [ownerId]);
    if (!rows[0]) throw new AgentError(404, 'not_found', 'Owner not found');
    const refusal = await mayOwnAgents(client, ownerId, { config, now });
    if (refusal) throw refusal;
    const { rows: counted } = await client.query(
      `SELECT count(*)::int AS n FROM users WHERE owner_user_id = $1 AND account_type = 'agent'`,
      [ownerId],
    );
    if (counted[0].n >= config.agents.maxPerOwner) {
      throw new AgentError(409, 'limit_reached', 'The owner has reached the agent limit');
    }
    const picked = await heldAgentGroups(client, ownerId, wanted);
    await client.query(
      `INSERT INTO users (id, email, display_name, account_type, owner_user_id, disables_at)
       VALUES ($1, $2, $3, 'agent', $4, $5)`,
      [id, `agent-${id}${AGENT_EMAIL_SUFFIX}`, agentName, ownerId, disablesAt],
    );
    for (const group of picked) {
      await client.query('INSERT INTO agent_groups (agent_id, group_id) VALUES ($1, $2)', [
        id,
        group.id,
      ]);
    }
    pickedNames = picked.map((g) => g.name).sort();
  });
  return {
    id,
    name: agentName,
    status: 'active',
    disables_at: disablesAt.toISOString(),
    groups: pickedNames,
  };
}

/**
 * Give an agent a new name. Names are not unique, so no conflict check.
 * @param {{ pool: import('pg').Pool, config?: any }} deps
 * @param {string} ownerId
 * @param {string} agentId
 * @param {string} name
 */
export async function renameAgent({ pool }, ownerId, agentId, name) {
  const agentName = cleanName(name);
  await findOwnAgent(pool, ownerId, agentId);
  await pool.query(
    `UPDATE users SET display_name = $3
      WHERE id = $1 AND owner_user_id = $2 AND account_type = 'agent'`,
    [agentId, ownerId, agentName],
  );
  return { id: agentId, name: agentName };
}

/**
 * Replace the groups an agent holds. Each group must be one the owner effectively holds
 * (implications included) and one agents may hold. Groups removed from the list end the agent's
 * sessions first, with back-channel logout. Groups are never added by implication.
 * @param {{ pool: import('pg').Pool, config: any, getProvider?: () => any }} deps
 * @param {string} ownerId
 * @param {string} agentId
 * @param {unknown} groupNames
 */
export async function setAgentGroups(deps, ownerId, agentId, groupNames) {
  const { pool } = deps;
  const wanted = cleanGroupNames(groupNames);
  await findOwnAgent(pool, ownerId, agentId);
  const toKeep = await heldAgentGroups(pool, ownerId, wanted);

  const { rows: current } = await pool.query(
    `SELECT g.name FROM agent_groups ag JOIN groups g ON g.id = ag.group_id WHERE ag.agent_id = $1`,
    [agentId],
  );
  const removedBefore = current.some((r) => !wanted.includes(r.name));
  // Logout is dispatched before the rows change: dispatching reads the agent's sessions.
  if (removedBefore) await endAgentSessions(deps, agentId, 'agent_group_removed');

  await inTransaction(pool, async (client) => {
    await findOwnAgent(client, ownerId, agentId, { lock: true });
    const keepIds = toKeep.map((g) => g.id);
    const { rowCount } = await client.query(
      'DELETE FROM agent_groups WHERE agent_id = $1 AND NOT (group_id = ANY($2::bigint[]))',
      [agentId, keepIds],
    );
    // A token refresh between the logout above and this DELETE could carry the removed group on,
    // so a second revoke runs whenever rows were actually deleted here.
    if (rowCount) await revokeUserSessions(client, agentId);
    for (const id of keepIds) {
      await client.query(
        'INSERT INTO agent_groups (agent_id, group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [agentId, id],
      );
    }
  });
  return { id: agentId, groups: await loadAgentGroups(pool, agentId, ownerId) };
}

/**
 * Extend an agent's expiry by AGENT_DEFAULT_DAYS from now. An agent that the expiry had switched
 * off is switched on again. A paused agent (disabled before its expiry) stays paused.
 * @param {{ pool: import('pg').Pool, config: any, now?: Date }} deps
 * @param {string} ownerId
 * @param {string} agentId
 */
export async function renewAgent({ pool, config, now = new Date() }, ownerId, agentId) {
  const disablesAt = new Date(now.getTime() + config.agents.defaultDays * DAY_MS);
  return inTransaction(pool, async (client) => {
    const agent = await findOwnAgent(client, ownerId, agentId, { lock: true });
    refuseIfAdminLocked(agent);
    const expired = agent.disables_at && new Date(agent.disables_at).getTime() <= now.getTime();
    const reactivate = agent.status === 'disabled' && expired;
    await client.query(
      `UPDATE users
          SET disables_at = $3,
              status = CASE WHEN $4::boolean THEN 'active' ELSE status END,
              disabled_at = CASE WHEN $4::boolean THEN NULL ELSE disabled_at END
        WHERE id = $1 AND owner_user_id = $2 AND account_type = 'agent'`,
      [agentId, ownerId, disablesAt, reactivate],
    );
    if (reactivate) await enqueueSubjectEvent(client, 'user.enabled', agentId, 'admin', now);
    return {
      id: agentId,
      status: reactivate ? 'active' : agent.status,
      disables_at: disablesAt.toISOString(),
    };
  });
}

/**
 * Pause an agent: it is disabled, and its sessions and tokens end with back-channel logout.
 * Pausing an agent that is already paused changes nothing.
 * @param {{ pool: import('pg').Pool, config: any, getProvider?: () => any }} deps
 * @param {string} ownerId
 * @param {string} agentId
 */
export async function pauseAgent(deps, ownerId, agentId) {
  const agent = await findOwnAgent(deps.pool, ownerId, agentId);
  if (agent.status !== 'disabled') {
    // Logout is dispatched before the update: dispatching reads the agent's sessions.
    await endAgentSessions(deps, agentId, 'agent_paused');
    await inTransaction(deps.pool, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE users SET status = 'disabled', disabled_at = now()
          WHERE id = $1 AND owner_user_id = $2 AND account_type = 'agent' AND status = 'active'`,
        [agentId, ownerId],
      );
      if (rowCount) {
        await revokeUserSessions(client, agentId);
        await enqueueSubjectEvent(client, 'user.disabled', agentId, 'admin');
      }
    });
  }
  return { id: agentId, status: 'disabled' };
}

/**
 * Resume a paused agent. An agent past its expiry must be renewed first.
 * @param {{ pool: import('pg').Pool, now?: Date }} deps
 * @param {string} ownerId
 * @param {string} agentId
 */
export async function resumeAgent({ pool, now = new Date() }, ownerId, agentId) {
  return inTransaction(pool, async (client) => {
    const agent = await findOwnAgent(client, ownerId, agentId, { lock: true });
    refuseIfAdminLocked(agent);
    if (agent.status === 'active') return { id: agentId, status: 'active' };
    if (agent.disables_at && new Date(agent.disables_at).getTime() <= now.getTime()) {
      throw new AgentError(409, 'expired', 'Renew the agent before resuming it');
    }
    await client.query(
      `UPDATE users SET status = 'active', disabled_at = NULL
        WHERE id = $1 AND owner_user_id = $2 AND account_type = 'agent'`,
      [agentId, ownerId],
    );
    await enqueueSubjectEvent(client, 'user.enabled', agentId, 'admin', now);
    return { id: agentId, status: 'active' };
  });
}

/**
 * Delete an agent. Its sessions end with back-channel logout first, then the row goes, with a
 * `user.deleted` event.
 * @param {{ pool: import('pg').Pool, config: any, getProvider?: () => any }} deps
 * @param {string} ownerId
 * @param {string} agentId
 */
export async function deleteAgent(deps, ownerId, agentId) {
  await findOwnAgent(deps.pool, ownerId, agentId);
  await endAgentSessions(deps, agentId, 'agent_deleted');
  await inTransaction(deps.pool, async (client) => {
    await findOwnAgent(client, ownerId, agentId, { lock: true });
    await deleteUserAccount(client, agentId, { reason: 'admin' });
  });
}

/**
 * What the owner sees for one agent: the state word, the groups in effect, and every group the
 * owner picked (the picks that are not in effect are shown as a note).
 * @param {import('pg').Pool} pool
 * @param {string} ownerId
 * @param {string} agentId
 * @param {{ now?: Date }} [options]
 */
export async function readOwnAgent(pool, ownerId, agentId, { now = new Date() } = {}) {
  const agent = await findOwnAgent(pool, ownerId, agentId);
  const groups = await loadAgentGroups(pool, agentId, ownerId);
  const { rows } = await pool.query(
    `SELECT g.name FROM agent_groups ag JOIN groups g ON g.id = ag.group_id
      WHERE ag.agent_id = $1 ORDER BY g.name`,
    [agentId],
  );
  return {
    id: agent.id,
    name: agent.display_name,
    status: agent.status,
    admin_locked: agent.admin_locked,
    disables_at: agent.disables_at,
    state: agentStateOf(agent, now),
    groups,
    picks: rows.map((r) => r.name),
  };
}

/**
 * The state word for an agent: `admin_disabled` (an administrator locked it), `paused` (the owner
 * paused it), `expired` (past its expiry date) or `active`.
 * @param {{ status: string, admin_locked?: boolean, disables_at?: Date | string | null }} agent
 * @param {Date} [now]
 * @returns {'active' | 'paused' | 'expired' | 'admin_disabled'}
 */
export function agentStateOf(agent, now = new Date()) {
  if (agent.admin_locked) return 'admin_disabled';
  const expired =
    Boolean(agent.disables_at) && new Date(agent.disables_at ?? 0).getTime() <= now.getTime();
  if (agent.status === 'disabled') return expired ? 'expired' : 'paused';
  return expired ? 'expired' : 'active';
}

/**
 * The owner's agents with their effective groups.
 * @param {import('pg').Pool} pool
 * @param {string} ownerId
 * @param {{ now?: Date }} [options]
 */
export async function listAgents(pool, ownerId, { now = new Date() } = {}) {
  const { rows } = await pool.query(
    `SELECT id, display_name, email, status, activates_at, disables_at, disabled_at, created_at, admin_locked
       FROM users
      WHERE owner_user_id = $1 AND account_type = 'agent'
      ORDER BY display_name, id`,
    [ownerId],
  );
  const items = [];
  for (const row of rows) {
    items.push({
      id: row.id,
      name: row.display_name,
      // The query only returns agents, so the row is an agent's.
      address: agentAddressOf({ account_type: 'agent', email: row.email }),
      status: row.status,
      state: agentStateOf(row, now),
      admin_locked: row.admin_locked,
      active: isAccountActive(row, now),
      created_at: row.created_at,
      disables_at: row.disables_at,
      groups: await loadAgentGroups(pool, row.id, ownerId),
    });
  }
  return items;
}

/**
 * The groups the owner may give an agent: the owner's effective groups that agents may hold.
 * @param {import('pg').Pool} pool
 * @param {string} ownerId
 */
export async function listAssignableGroups(pool, ownerId) {
  const groups = await effectiveGroupsOf(pool, ownerId);
  return groups
    .filter((g) => isGroupAllowedForAgents(g.name, g.agents_allowed))
    .map((g) => ({ id: Number(g.id), name: g.name }));
}

/**
 * End the sessions of every agent of an owner, with back-channel logout. Used when the owner is
 * disabled: the agents keep their own status, so they work again once the owner does.
 * @param {{ pool: import('pg').Pool, config: any, getProvider?: () => any }} deps
 * @param {string} ownerId
 * @param {string} reason
 * @returns {Promise<number>} agents handled
 */
export async function endOwnerAgentSessions(deps, ownerId, reason) {
  const { rows } = await deps.pool.query(
    `SELECT id FROM users WHERE owner_user_id = $1 AND account_type = 'agent' ORDER BY id`,
    [ownerId],
  );
  // Bounded and parallel: each agent's logouts are sent BACKCHANNEL_CONCURRENCY at a time, and one
  // agent's failure does not stop the others. The first failure is rethrown once all are tried.
  const errors = await forEachLimit(rows, BACKCHANNEL_CONCURRENCY, (row) =>
    endAgentSessions(deps, row.id, reason),
  );
  if (errors.length > 0) throw errors[0];
  return rows.length;
}

/**
 * Before a person is deleted, send back-channel logout for the person and for each of their
 * agents. Nothing is revoked here: deleteUserAccount revokes in its own transaction, so a deletion
 * that is refused afterwards does not end anyone's sessions.
 * @param {{ pool: import('pg').Pool, config: any, getProvider?: () => any }} deps
 * @param {string} userId
 * @param {string} reason sent to the clients as the mcp-revoke reason
 * @returns {Promise<number>} accounts that were sent logouts (the person and agents)
 */
export async function sendDeletionLogouts({ pool, config, getProvider }, userId, reason) {
  const { rows } = await pool.query(
    `SELECT id FROM users WHERE id = $1 OR (owner_user_id = $1 AND account_type = 'agent') ORDER BY id`,
    [userId],
  );
  // Bounded and parallel, as in endOwnerAgentSessions. Nothing is revoked here.
  const errors = await forEachLimit(rows, BACKCHANNEL_CONCURRENCY, (row) =>
    dispatchAllBackchannelLogouts({
      config,
      pool,
      getProvider,
      userId: row.id,
      reason,
      revoke: false,
    }),
  );
  if (errors.length > 0) throw errors[0];
  return rows.length;
}

/**
 * The agents that hold a group (picked it), for a change that takes the group away from them.
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {number} groupId
 * @returns {Promise<string[]>}
 */
export async function agentIdsHoldingGroup(db, groupId) {
  const { rows } = await db.query(
    'SELECT DISTINCT agent_id FROM agent_groups WHERE group_id = $1 ORDER BY agent_id',
    [groupId],
  );
  return rows.map((r) => String(r.agent_id));
}

/**
 * End the sessions of some agents, with back-channel logout. Call it after the change is committed
 * (or, for a delete, before the rows go); the caller then revokes again (revokeAgentSessions).
 * @param {{ pool: import('pg').Pool, config: any, getProvider?: () => any }} deps
 * @param {string[]} agentIds
 * @param {string} reason
 */
export async function endAgentsSessions(deps, agentIds, reason) {
  for (const id of agentIds) await endAgentSessions(deps, id, reason);
}

/**
 * Revoke the sessions and tokens of some agents in one transaction (the second revoke of a
 * change, after the logouts went out).
 * @param {import('pg').Pool} pool
 * @param {string[]} agentIds
 */
export async function revokeAgentSessions(pool, agentIds) {
  if (agentIds.length === 0) return;
  await inTransaction(pool, async (client) => {
    for (const id of agentIds) await revokeUserSessions(client, id);
  });
}
