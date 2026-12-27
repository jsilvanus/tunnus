import { audit } from '../audit.js';
import { checkEntries } from './checks.js';
import { reason } from './reasons.js';
import { entryHash } from './entries.js';
import { movedLabelEntries } from './identity.js';
import { BUSY, runCapFor, tryStartRun, withStateRow } from './stateRow.js';

/**
 * Web runs of selected staged entries (docs/cli-mcp.md, "Runs from the web").
 *
 * One transaction holds the user's `mcp_state` row (SELECT ... FOR UPDATE) from the first check to
 * the last call, so nothing else can change the list meanwhile. Stage, remove and clear wait for the
 * row (src/mcp/stateRow.js); they join the list after the run, and are never run by it.
 *
 * Rules, in order:
 *  1. Every selected id must still be on the list with the same hash. Otherwise nothing runs.
 *  2. The checks run over the selected entries only, in list order. If one fails, nothing runs.
 *  3. The selected entries run in list order and stop at the first failure. The entries that
 *     succeeded leave the list; the failed one and everything unselected or not reached stay.
 *  4. A run that ran at least one call leaves the list unlocked. A run does not need the lock.
 */

/**
 * @typedef {{ id: string, operationId: string, command?: string, params?: any, body?: any, stagedBy?: any }} Entry
 * @typedef {{ id: string, hash: string }} Selection
 * @typedef {{
 *   status: 'ran' | 'partial' | 'changed' | 'checks' | 'empty' | 'failed' | 'busy',
 *   executed: Array<{ id: string, operationId: string, prepared: any }>,
 *   failed: { id: string, prepared: any, error: string } | null,
 *   changed: string[],
 *   checks: Array<{ id: string, number: number, prepared: any, reasons: import('./reasons.js').Reason[] }>,
 *   notRun: number,
 *   links: Array<{ id: string, url: string, groups: string[] }>,
 * }} RunResult
 */

/**
 * @param {import('pg').Pool} pool
 * @param {{
 *   userId: string,
 *   selections: Selection[],
 *   spec: any,
 *   callApi: (op: any, args: { params: Record<string, unknown>, body?: unknown }) => Promise<{ status: number, body: any }>,
 *   opsById: Map<string, any>,
 *   describeItems?: (items: Entry[]) => Promise<any[]>,
 *   ip?: string | null,
 *   actorUserId?: string | null,
 *   waitMs?: number,
 *   createInvite?: (userId: string, body: any) => Promise<{ url: string, groups: string[] }>,
 * }} options
 * @returns {Promise<RunResult>}
 */
export async function runDbMcpSelection(pool, options) {
  /** @type {RunResult} */
  const empty = {
    status: 'empty',
    executed: [],
    failed: null,
    changed: [],
    checks: [],
    notRun: 0,
    links: [],
  };
  if (!options.userId || options.selections.length === 0) return empty;
  const release = tryStartRun(options.userId, runCapFor(pool.options?.max ?? 10));
  if (!release) return { ...empty, status: 'busy' };
  try {
    return await runSelection(pool, options);
  } finally {
    release();
  }
}

/**
 * Whether a user reference names the account the run is signed in with. The reference may be an id in
 * any case, an address, or a pseudo:/ref: value: it is resolved the way the API resolves it.
 * @param {string | undefined} ref
 * @param {{ actorUserId: string | null, callApi: any, getUserOp: any }} ctx
 * @returns {Promise<boolean>}
 */
async function namesActor(ref, { actorUserId, callApi, getUserOp }) {
  if (!actorUserId || typeof ref !== 'string' || ref.length === 0) return false;
  const actor = actorUserId.toLowerCase();
  if (ref.toLowerCase() === actor) return true;
  if (!getUserOp) return false;
  try {
    // An internal read: asks the API who the reference names now, after the entries run so far.
    const res = await callApi(getUserOp, { params: { userId: ref }, internal: true });
    return String(res.body?.id ?? '').toLowerCase() === actor;
  } catch {
    return false;
  }
}

/**
 * @param {import('pg').Pool} pool
 * @param {{
 *   userId: string,
 *   selections: Selection[],
 *   spec: any,
 *   callApi: (op: any, args: { params: Record<string, unknown>, body?: unknown }) => Promise<{ status: number, body: any }>,
 *   opsById: Map<string, any>,
 *   describeItems?: (items: Entry[]) => Promise<any[]>,
 *   ip?: string | null,
 *   actorUserId?: string | null,
 *   waitMs?: number,
 *   createInvite?: (userId: string, body: any) => Promise<{ url: string, groups: string[] }>,
 * }} options
 * @returns {Promise<RunResult>}
 */
async function runSelection(
  pool,
  {
    userId,
    selections,
    spec,
    callApi,
    opsById,
    describeItems,
    ip = null,
    actorUserId = null,
    waitMs,
    createInvite,
  },
) {
  /** @type {RunResult} */
  const empty = {
    status: 'empty',
    executed: [],
    failed: null,
    changed: [],
    checks: [],
    notRun: 0,
    links: [],
  };
  const selectedIds = new Set(selections.map((s) => s.id));

  /** @type {RunResult | null} */
  let decided = null;
  /** @type {{ result: RunResult, selectedItems: Entry[] } | null} */
  let finished = null;

  const outcome = await withStateRow(
    pool,
    userId,
    async (client) => {
      const { rows } = await client.query('SELECT commit_list FROM mcp_state WHERE user_id = $1', [
        userId,
      ]);
      const list = /** @type {Entry[]} */ (
        Array.isArray(rows[0]?.commit_list) ? rows[0].commit_list : []
      );
      const byId = new Map(list.map((item) => [item.id, item]));

      // 1. The selection must still match the list.
      const changed = selections
        .filter((s) => {
          const item = byId.get(s.id);
          return !item || entryHash(item) !== s.hash;
        })
        .map((s) => s.id);
      if (changed.length > 0) {
        decided = { ...empty, status: 'changed', changed };
        return null;
      }

      // Selected entries, in list order.
      const selectedItems = list.filter((item) => selectedIds.has(item.id));

      // A label that moved to another person since the entry was staged: the entry does not run.
      // Read in this transaction, with the labels locked, so that a move cannot slip in before the run.
      const moved = await movedLabelEntries(client, userId, selectedItems);

      // 2. The checks over the selection alone. Deleting the account the run is signed in with is
      // refused here: it would need the row this run holds.
      // Reasons number the entries as the list shows them.
      const position = new Map(list.map((item, i) => [item.id, i]));
      const numberOf = (/** @type {number} */ i) => (position.get(selectedItems[i]?.id) ?? i) + 1;
      const checks = await checkEntries(selectedItems, { spec, callApi, numberOf });
      const getUserOp = opsById.get('getUser');
      /** @type {Set<string>} */
      const selfDeletes = new Set();
      for (const item of selectedItems) {
        if (
          item.operationId === 'deleteUser' &&
          (await namesActor(item.params?.userId, { actorUserId, callApi, getUserOp }))
        ) {
          selfDeletes.add(item.id);
        }
      }
      const failures = selectedItems
        .map((item, i) => ({
          item,
          reasons: [
            ...checks[i].reasons,
            ...(moved.has(item.id) ? [reason('check_label_moved')] : []),
            ...(selfDeletes.has(item.id) ? [reason('check_self_delete')] : []),
          ],
        }))
        .filter((f) => f.reasons.length > 0);
      if (failures.length > 0) {
        // The same checks over the whole list: a failure that a left-out entry would fix is named.
        const full = await checkEntries(list, { spec, callApi });
        const failed = await Promise.all(
          failures.map(async ({ item, reasons: own }) => {
            const at = position.get(item.id) ?? 0;
            const reasons = [...own];
            if (full[at]?.ok) {
              for (const dep of full[at].dependsOn) {
                const depItem = list[dep];
                if (depItem && !selectedIds.has(depItem.id)) {
                  reasons.push(reason('check_needs_unselected', { entry: dep + 1 }));
                }
              }
            }
            const prepared = describeItems ? (await describeItems([item]))[0] : null;
            return { id: item.id, number: at + 1, prepared, reasons };
          }),
        );
        decided = { ...empty, status: 'checks', checks: failed };
        return null;
      }

      // 3. Run them, in order, while holding the row.
      const prepared = describeItems
        ? await describeItems(selectedItems)
        : selectedItems.map(() => null);
      /** @type {RunResult['executed']} */
      const executed = [];
      /** @type {RunResult['links']} */
      const links = [];
      /** @type {RunResult['failed']} */
      let failedRun = null;
      /** @type {Set<string>} */
      const succeeded = new Set();
      for (let i = 0; i < selectedItems.length; i++) {
        const item = selectedItems[i];
        const op = opsById.get(item.operationId);
        try {
          if (!op) throw new Error(`Unknown operation ${item.operationId}`);
          // Checked again just before the call: an address an earlier entry of this run changed
          // may now name the signed-in account.
          if (
            item.operationId === 'deleteUser' &&
            (await namesActor(item.params?.userId, {
              actorUserId,
              callApi,
              getUserOp: opsById.get('getUser'),
            }))
          ) {
            throw new Error('The account you are signed in with cannot be deleted by a run');
          }
          if (item.operationId === 'createInvitation') {
            // Staged only: made as the signed-in person, under the same rules as the invitations page
            // (createInvitation checks them). The link goes to the caller's result only.
            if (!createInvite) throw new Error('Invitations cannot be created in this run');
            const runner = String(actorUserId ?? userId).toLowerCase();
            if (item.stagedBy?.userId && String(item.stagedBy.userId).toLowerCase() !== runner) {
              throw new Error('Only the person who staged this invitation can run it');
            }
            const made = await createInvite(actorUserId ?? userId, item.body);
            links.push({ id: item.id, url: made.url, groups: made.groups });
          } else {
            await callApi(op, { params: item.params ?? {}, body: item.body });
          }
          succeeded.add(item.id);
          executed.push({ id: item.id, operationId: item.operationId, prepared: prepared[i] });
        } catch (err) {
          failedRun = {
            id: item.id,
            prepared: prepared[i],
            error: err instanceof Error ? err.message : String(err),
          };
          break;
        }
      }

      // 4. Leave out what succeeded; unlock when something ran.
      const remaining = list.filter((item) => !succeeded.has(item.id));
      if (succeeded.size > 0) {
        await client.query(
          'UPDATE mcp_state SET commit_list = $1::jsonb, list_locked = false, updated_at = now() WHERE user_id = $2',
          [JSON.stringify(remaining), userId],
        );
      }
      const notRun = selectedItems.length - executed.length - (failedRun ? 1 : 0);
      const status = failedRun ? (executed.length > 0 ? 'partial' : 'failed') : 'ran';
      finished = {
        result: { status, executed, failed: failedRun, changed: [], checks: [], notRun, links },
        selectedItems,
      };
      return null;
    },
    { waitMs },
  );

  if (outcome === BUSY) return { ...empty, status: 'busy' };
  if (decided) return /** @type {RunResult} */ (decided);
  if (!finished) return empty;
  const { result, selectedItems } = /** @type {{ result: RunResult, selectedItems: Entry[] }} */ (
    finished
  );
  await audit(pool, {
    action: 'mcp.commit_run',
    actorUserId,
    ip,
    details: {
      selected: selectedItems.length,
      executed: result.executed.length,
      executedIds: result.executed.map((e) => e.id),
      failedId: result.failed?.id ?? null,
      status: result.status,
    },
  });
  return result;
}

/**
 * Remove one entry. Waits for a run in progress (without holding a connection).
 * @param {import('pg').Pool} pool
 * @param {{ userId: string, entryId: string, ip?: string | null, waitMs?: number }} options
 * @returns {Promise<{ ok: true, removed: Entry } | { ok: false, reason: 'not_found' | 'busy' }>}
 */
export async function removeDbMcpEntry(pool, { userId, entryId, ip = null, waitMs }) {
  /** @type {Entry | null} */
  let removed = null;
  const outcome = await withStateRow(
    pool,
    userId,
    async (client) => {
      const { rows } = await client.query('SELECT commit_list FROM mcp_state WHERE user_id = $1', [
        userId,
      ]);
      const list = /** @type {Entry[]} */ (
        Array.isArray(rows[0]?.commit_list) ? rows[0].commit_list : []
      );
      const hit = list.find((item) => item.id === entryId);
      if (!hit) return false;
      removed = hit;
      await client.query(
        'UPDATE mcp_state SET commit_list = $1::jsonb, updated_at = now() WHERE user_id = $2',
        [JSON.stringify(list.filter((item) => item.id !== entryId)), userId],
      );
      return true;
    },
    { waitMs },
  );
  if (outcome === BUSY) return { ok: false, reason: 'busy' };
  if (!outcome || !removed) return { ok: false, reason: 'not_found' };
  await audit(pool, {
    action: 'mcp.entry_removed',
    actorUserId: userId,
    ip,
    details: { entryId, operationId: /** @type {Entry} */ (removed).operationId },
  });
  return { ok: true, removed };
}
