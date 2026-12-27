import { ApiError } from '../client/http.js';
import { audit } from '../audit.js';
import { BUSY, LOCK_NOT_AVAILABLE, runCapFor, tryStartRun, withStateRow } from './stateRow.js';
import { MAX_STAGED } from './entries.js';
import { movedLabelEntries } from './identity.js';
import { reason, reasonText } from './reasons.js';

/**
 * @typedef {import('../client/mcpState.js').StagedAction} StagedAction
 * @typedef {{
 *   fixedTimeUntil: string | null,
 *   listLocked: boolean,
 *   commitList: StagedAction[],
 *   updatedAt: string,
 *   userId: string | null,
 * }} DbMcpState
 */

/**
 * @param {import('pg').Pool} pool
 * @param {string | null | undefined} userId
 * @returns {Promise<DbMcpState>}
 */
export async function getDbMcpState(pool, userId) {
  if (!userId) {
    return {
      fixedTimeUntil: null,
      listLocked: false,
      commitList: [],
      updatedAt: new Date().toISOString(),
      userId: null,
    };
  }
  const { rows } = await pool.query(
    'SELECT fixed_time_until, list_locked, commit_list, updated_at FROM mcp_state WHERE user_id = $1',
    [userId],
  );
  if (!rows[0]) {
    await pool.query(
      "INSERT INTO mcp_state (user_id, fixed_time_until, list_locked, commit_list) VALUES ($1, NULL, false, '[]'::jsonb) ON CONFLICT (user_id) DO NOTHING",
      [userId],
    );
    return {
      fixedTimeUntil: null,
      listLocked: false,
      commitList: [],
      updatedAt: new Date().toISOString(),
      userId,
    };
  }
  const r = rows[0];
  return {
    fixedTimeUntil: r.fixed_time_until ? new Date(r.fixed_time_until).toISOString() : null,
    listLocked: Boolean(r.list_locked),
    commitList: Array.isArray(r.commit_list) ? r.commit_list : [],
    updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : new Date().toISOString(),
    userId,
  };
}

/**
 * The row's fields as the state the page and the tools read.
 * @param {any} r
 * @param {string} userId
 * @returns {DbMcpState}
 */
function stateOf(r, userId) {
  return {
    fixedTimeUntil: r.fixed_time_until ? new Date(r.fixed_time_until).toISOString() : null,
    listLocked: Boolean(r.list_locked),
    commitList: Array.isArray(r.commit_list) ? r.commit_list : [],
    updatedAt: new Date(r.updated_at).toISOString(),
    userId,
  };
}

/**
 * Open a 15-minute (or any number of minutes) window, or cancel it with 0. Waits for a run in progress
 * without holding a connection; answers busy when the run does not finish in time.
 * @param {import('pg').Pool} pool
 * @param {{ userId: string, minutes?: number, waitMs?: number }} options
 * @returns {Promise<{ ok: true, state: DbMcpState } | { ok: false, busy: true }>}
 */
export async function setDbMcpFixedTime(pool, { userId, minutes = 15, waitMs }) {
  if (!userId) throw new Error('userId is required');
  const until = minutes > 0 ? new Date(Date.now() + minutes * 60 * 1000).toISOString() : null;
  await ensureStateRow(pool, userId);
  const outcome = await withStateRow(
    pool,
    userId,
    async (client) => {
      const { rows } = await client.query(
        `UPDATE mcp_state SET fixed_time_until = $2, updated_at = now() WHERE user_id = $1
         RETURNING fixed_time_until, list_locked, commit_list, updated_at`,
        [userId, until],
      );
      return stateOf(rows[0], userId);
    },
    { waitMs },
  );
  if (outcome === BUSY) return { ok: false, busy: true };
  return { ok: true, state: outcome };
}

/**
 * Lock or unlock the list. Waits for a run in progress without holding a connection, like the window.
 * @param {import('pg').Pool} pool
 * @param {{ userId: string, locked: boolean, waitMs?: number }} options
 * @returns {Promise<{ ok: true, state: DbMcpState } | { ok: false, busy: true }>}
 */
export async function setDbMcpLock(pool, { userId, locked, waitMs }) {
  if (!userId) throw new Error('userId is required');
  await ensureStateRow(pool, userId);
  const outcome = await withStateRow(
    pool,
    userId,
    async (client) => {
      const { rows } = await client.query(
        `UPDATE mcp_state SET list_locked = $2, updated_at = now() WHERE user_id = $1
         RETURNING fixed_time_until, list_locked, commit_list, updated_at`,
        [userId, Boolean(locked)],
      );
      return stateOf(rows[0], userId);
    },
    { waitMs },
  );
  if (outcome === BUSY) return { ok: false, busy: true };
  return { ok: true, state: outcome };
}

/**
 * The row exists before it is locked (a row that does not exist cannot be locked).
 * @param {import('pg').Pool} pool
 * @param {string} userId
 */
async function ensureStateRow(pool, userId) {
  await pool.query(
    "INSERT INTO mcp_state (user_id, fixed_time_until, list_locked, commit_list) VALUES ($1, NULL, false, '[]'::jsonb) ON CONFLICT (user_id) DO NOTHING",
    [userId],
  );
}

/**
 * Stage an action into the user's commit list. Only appends while the list is unlocked. While a web
 * run holds the row, this waits without holding a connection (src/mcp/stateRow.js); after
 * `WAIT_MS` it gives up with `busy`.
 * @param {import('pg').Pool} pool
 * @param {{
 *   userId: string,
 *   action: Omit<StagedAction, 'id' | 'stagedAt'>,
 *   actor?: { userId?: string, email?: string, label?: string } | null,
 *   waitMs?: number,
 * }} options
 * @returns {Promise<{ ok: true, staged: StagedAction } | { ok: false, reason: 'missing_user' | 'locked' | 'busy' | 'full' }>}
 */
export async function stageDbMcpAction(pool, { userId, action, actor = null, waitMs }) {
  if (!userId) return { ok: false, reason: 'missing_user' };
  const id = `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  /** @type {StagedAction} */
  const staged = {
    id,
    ...action,
    stagedAt: new Date().toISOString(),
    stagedBy: actor ?? null,
  };
  await pool.query(
    "INSERT INTO mcp_state (user_id, fixed_time_until, list_locked, commit_list) VALUES ($1, NULL, false, '[]'::jsonb) ON CONFLICT (user_id) DO NOTHING",
    [userId],
  );
  const outcome = await withStateRow(
    pool,
    userId,
    async (client) => {
      const { rows } = await client.query(
        'SELECT list_locked, jsonb_array_length(commit_list) AS entries FROM mcp_state WHERE user_id = $1',
        [userId],
      );
      if (!rows[0] || rows[0].list_locked)
        return /** @type {const} */ ({ ok: false, reason: 'locked' });
      if (Number(rows[0].entries) >= MAX_STAGED)
        return /** @type {const} */ ({ ok: false, reason: 'full' });
      await client.query(
        `UPDATE mcp_state SET commit_list = commit_list || $1::jsonb, updated_at = now()
          WHERE user_id = $2`,
        [JSON.stringify([staged]), userId],
      );
      return /** @type {const} */ ({ ok: true, staged });
    },
    { waitMs },
  );
  if (outcome === BUSY) return { ok: false, reason: 'busy' };
  return outcome;
}

/**
 * Empty the staged list. `refuseLocked` (the MCP tool) clears only while the list is unlocked, so a
 * lock set by the web page cannot be overtaken. The web "Clear list" button clears a locked list too.
 * While a web run holds the row, this waits (src/mcp/stateRow.js) and then answers `busy`.
 * @param {import('pg').Pool} pool
 * @param {{ userId: string, refuseLocked?: boolean, waitMs?: number }} options
 * @returns {Promise<{ ok: boolean, busy?: boolean }>}
 */
export async function clearDbMcpCommitList(pool, { userId, refuseLocked = false, waitMs }) {
  if (!userId) return { ok: true };
  const outcome = await withStateRow(
    pool,
    userId,
    async (client) => {
      if (!refuseLocked) {
        await client.query(
          "UPDATE mcp_state SET commit_list = '[]'::jsonb, updated_at = now() WHERE user_id = $1",
          [userId],
        );
        return { ok: true };
      }
      const { rows } = await client.query('SELECT list_locked FROM mcp_state WHERE user_id = $1', [
        userId,
      ]);
      if (rows[0]?.list_locked) return { ok: false };
      await client.query(
        "UPDATE mcp_state SET commit_list = '[]'::jsonb, updated_at = now() WHERE user_id = $1",
        [userId],
      );
      return { ok: true };
    },
    { waitMs },
  );
  if (outcome === BUSY) return { ok: false, busy: true };
  return outcome;
}

const RUN_BUSY = 'A run of the commit list is in progress. Try again in a moment.';

/**
 * Execute the staged commit list against the API for a specific user.
 * Requires list_locked === true!
 * @param {import('pg').Pool} pool
 * @param {{
 *   userId: string,
 *   callApi: (op: any, args: { params: Record<string, unknown>, body?: unknown }) => Promise<{ status: number, body: any }>,
 *   opsById: Map<string, any>,
 *   ip?: string | null,
 * }} options
 * @returns {Promise<{ ok: true, executed: any[], skipped?: string[] } | { ok: false, busy?: true, error: string, executed: any[] }>}
 */
export async function executeDbMcpCommitList(pool, { userId, callApi, opsById, ip = null }) {
  if (!userId) return { ok: false, error: 'User is required to execute commit list', executed: [] };
  const release = tryStartRun(userId, runCapFor(pool.options?.max ?? 10));
  if (!release) return { ok: false, busy: true, error: RUN_BUSY, executed: [] };
  /** @type {import('pg').PoolClient} */
  let client;
  try {
    client = await pool.connect();
  } catch (err) {
    release();
    throw err;
  }
  try {
    await client.query('BEGIN');
    // NOWAIT: a run that holds the row answers busy at once; the connection is not kept waiting.
    let rows;
    try {
      ({ rows } = await client.query(
        'SELECT list_locked, commit_list FROM mcp_state WHERE user_id = $1 FOR UPDATE NOWAIT',
        [userId],
      ));
    } catch (err) {
      await client.query('ROLLBACK');
      if (/** @type {any} */ (err)?.code === LOCK_NOT_AVAILABLE) {
        return { ok: false, busy: true, error: RUN_BUSY, executed: [] };
      }
      throw err;
    }
    if (!rows[0]) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'MCP state not found for user', executed: [] };
    }
    if (!rows[0].list_locked) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'Commit list must be locked before execution', executed: [] };
    }
    const list = Array.isArray(rows[0].commit_list) ? rows[0].commit_list : [];
    if (list.length === 0) {
      await client.query('COMMIT');
      return { ok: true, executed: [] };
    }

    /** @type {any[]} */
    const executed = [];
    const remaining = [...list];
    // Labels that moved since staging: their entries do not run (read in this transaction).
    const moved = await movedLabelEntries(client, userId, list);

    // Staged-only entries (an invitation) run only on the changes page: they stay on the list, and the
    // entries after them still run.
    /** @type {any[]} */
    const kept = [];
    const isStagedOnly = (/** @type {any} */ item) =>
      opsById.get(item.operationId)?.stagedOnly === true;
    while (remaining.length > 0) {
      if (isStagedOnly(remaining[0])) {
        kept.push(remaining.shift());
        continue;
      }
      const item = remaining[0];
      if (moved.has(item.id)) {
        await client.query(
          'UPDATE mcp_state SET commit_list = $1::jsonb, updated_at = now() WHERE user_id = $2',
          [JSON.stringify([...kept, ...remaining]), userId],
        );
        await client.query('COMMIT');
        return {
          ok: false,
          error: `${reasonText(reason('check_label_moved'))} (${item.id})`,
          executed,
        };
      }
      const op = opsById.get(item.operationId);
      if (!op) {
        await client.query(
          'UPDATE mcp_state SET commit_list = $1::jsonb, updated_at = now() WHERE user_id = $2',
          [JSON.stringify([...kept, ...remaining]), userId],
        );
        await client.query('COMMIT');
        return {
          ok: false,
          error: `Unknown operation in commit list: ${item.operationId}`,
          executed,
        };
      }
      try {
        const res = await callApi(op, { params: item.params, body: item.body });
        executed.push({
          id: item.id,
          operationId: item.operationId,
          command: item.command,
          status: res.status,
          body: res.body,
        });
        remaining.shift();
      } catch (err) {
        await client.query(
          'UPDATE mcp_state SET commit_list = $1::jsonb, updated_at = now() WHERE user_id = $2',
          [JSON.stringify([...kept, ...remaining]), userId],
        );
        await client.query('COMMIT');
        const errMsg = err instanceof ApiError ? err.message : String(err);
        return {
          ok: false,
          error: `Failed executing ${item.command} (${item.id}): ${errMsg}`,
          executed,
        };
      }
    }

    await client.query(
      'UPDATE mcp_state SET commit_list = $1::jsonb, updated_at = now() WHERE user_id = $2',
      [JSON.stringify(kept), userId],
    );
    await client.query('COMMIT');

    await audit(pool, {
      action: 'mcp.commit_executed',
      actorUserId: userId,
      ip,
      details: { count: executed.length, executedIds: executed.map((e) => e.id) },
    });

    return { ok: true, executed, skipped: kept.map((item) => item.id) };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    release();
  }
}
