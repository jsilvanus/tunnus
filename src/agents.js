import { randomUUID } from 'node:crypto';
import {
  deleteUserAccount,
  effectiveGroupsOf,
  isAccountActive,
  loadAgentGroups,
  revokeUserSessions,
} from './accounts.js';
import { AGENT_EMAIL_SUFFIX, isGroupAllowedForAgents } from './agentRules.js';
import { dispatchAllBackchannelLogouts } from './oidc/backchannel.js';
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
async function findOwnAgent(db, ownerId, agentId, { lock = false } = {}) {
  const found = UUID.test(String(agentId));
  const { rows } = found
    ? await db.query(
        `SELECT id, display_name, status, disables_at, disabled_at, created_at, admin_locked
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
 * Create an agent for a person. The owner row is locked, so the per-owner limit and the owner's
 * status are checked against a consistent state. The agent starts with no groups, is active, and
 * expires after AGENT_DEFAULT_DAYS. Its id and placeholder address are generated together.
 * @param {{ pool: import('pg').Pool, config: any }} deps
 * @param {string} ownerId
 * @param {string} name
 * @param {{ now?: Date }} [options]
 */
export async function createAgent({ pool, config }, ownerId, name, { now = new Date() } = {}) {
  if (!config.agents.enabled)
    throw new AgentError(404, 'feature_disabled', 'Agent accounts are not enabled');
  const agentName = cleanName(name);
  const id = randomUUID();
  const disablesAt = new Date(now.getTime() + config.agents.defaultDays * DAY_MS);
  await inTransaction(pool, async (client) => {
    const { rows } = await client.query(
      'SELECT id, account_type, status, activates_at, disables_at FROM users WHERE id = $1 FOR UPDATE',
      [ownerId],
    );
    const owner = rows[0];
    if (!owner) throw new AgentError(404, 'not_found', 'Owner not found');
    if (owner.account_type !== 'person') {
      throw new AgentError(403, 'forbidden', 'Only a person can own an agent');
    }
    if (!isAccountActive(owner, now)) {
      throw new AgentError(403, 'owner_inactive', 'The owner account is not active');
    }
    const ownerGroups = config.agents.ownerGroups;
    if (ownerGroups.length > 0) {
      const held = (await effectiveGroupsOf(client, ownerId)).map((g) => g.name);
      if (!held.some((name) => ownerGroups.includes(name))) {
        throw new AgentError(403, 'forbidden', 'The owner may not create agents');
      }
    }
    const { rows: counted } = await client.query(
      `SELECT count(*)::int AS n FROM users WHERE owner_user_id = $1 AND account_type = 'agent'`,
      [ownerId],
    );
    if (counted[0].n >= config.agents.maxPerOwner) {
      throw new AgentError(409, 'limit_reached', 'The owner has reached the agent limit');
    }
    await client.query(
      `INSERT INTO users (id, email, display_name, account_type, owner_user_id, disables_at)
       VALUES ($1, $2, $3, 'agent', $4, $5)`,
      [id, `agent-${id}${AGENT_EMAIL_SUFFIX}`, agentName, ownerId, disablesAt],
    );
  });
  return {
    id,
    name: agentName,
    status: 'active',
    disables_at: disablesAt.toISOString(),
    groups: [],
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
  if (
    !Array.isArray(groupNames) ||
    groupNames.length > MAX_GROUPS_PER_REQUEST ||
    !groupNames.every((g) => typeof g === 'string' && g.length > 0)
  ) {
    throw new AgentError(400, 'invalid_request', 'groups must be a list of group names');
  }
  const wanted = [...new Set(groupNames)];
  await findOwnAgent(pool, ownerId, agentId);

  const held = new Map((await effectiveGroupsOf(pool, ownerId)).map((g) => [g.name, g]));
  /** @type {{ id: string }[]} */
  const toKeep = [];
  for (const name of wanted) {
    const group = held.get(name);
    if (!group) throw new AgentError(400, 'group_not_held', 'The owner does not hold this group');
    if (!isGroupAllowedForAgents(name, group.agents_allowed)) {
      throw new AgentError(400, 'group_not_allowed', 'Agents may not hold this group');
    }
    toKeep.push(group);
  }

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
 * The owner's agents with their effective groups.
 * @param {import('pg').Pool} pool
 * @param {string} ownerId
 * @param {{ now?: Date }} [options]
 */
export async function listAgents(pool, ownerId, { now = new Date() } = {}) {
  const { rows } = await pool.query(
    `SELECT id, display_name, status, activates_at, disables_at, disabled_at, created_at, admin_locked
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
      status: row.status,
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
  for (const row of rows) {
    await endAgentSessions(deps, row.id, reason);
  }
  return rows.length;
}
