import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { createApiClient } from '../src/client/http.js';
import { clientOperations } from '../src/client/operations.js';
import { entryHash, selectionValue } from '../src/mcp/entries.js';
import {
  clearDbMcpCommitList,
  executeDbMcpCommitList,
  getDbMcpState,
  setDbMcpFixedTime,
  setDbMcpLock,
  stageDbMcpAction,
} from '../src/mcp/dbState.js';
import { removeDbMcpEntry, runDbMcpSelection } from '../src/mcp/commitRun.js';
import { createLocalAdminFetch } from '../src/app.js';
import { createAdminRouter } from '../src/admin/router.js';
import { ADMIN_EMAIL, startAdmin } from './helpers/admin.js';
import { reasonText } from '../src/mcp/reasons.js';

const spec = loadSpec();
const opsById = new Map(clientOperations(spec).map((o) => [o.operationId, o]));

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {(op: any, args: any) => Promise<any>} */
let realCall;
const PERSON_EMAIL = 'run.person@example.org';
const PERSON_NAME = 'Run Person';
let personId = '';

/**
 * A stored entry as the MCP server stages it.
 * @param {string} operationId
 * @param {{ params?: Record<string, unknown>, body?: unknown }} [fields]
 */
function action(operationId, fields = {}) {
  const op = opsById.get(operationId);
  if (!op) throw new Error(`no operation ${operationId}`);
  return {
    operationId,
    command: op.command,
    summary: op.summary,
    method: op.method,
    path: op.path,
    params: fields.params ?? {},
    body: op.bodySchema ? fields.body : undefined,
    stagedBy: null,
  };
}

/** @returns {Promise<any>} */
const state = () => getDbMcpState(t.pool, t.adminId);

/** Stage one entry directly (the checks are the MCP server's, tested elsewhere). */
async function stage(/** @type {any} */ entry) {
  const res = await stageDbMcpAction(t.pool, { userId: t.adminId, action: entry });
  if (!res.ok) throw new Error(`stage refused: ${res.reason}`);
  return res.staged;
}

/** @param {any[]} items */
const selectionsFor = (items) => items.map((item) => ({ id: item.id, hash: entryHash(item) }));

/** Reset the admin's list and lock. */
async function reset() {
  await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
  await clearDbMcpCommitList(t.pool, { userId: t.adminId });
}

/** @param {string} name */
const groupExists = async (name) =>
  (await t.pool.query('SELECT 1 FROM groups WHERE name = $1', [name])).rowCount === 1;

/** @param {Partial<Parameters<typeof runDbMcpSelection>[1]>} [extra] */
const run = (extra = {}) =>
  runDbMcpSelection(t.pool, {
    userId: t.adminId,
    actorUserId: t.adminId,
    spec,
    callApi: realCall,
    opsById,
    ...extra,
    selections: /** @type {any} */ (extra.selections ?? []),
  });

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_runs_it', env: { MCP_ENABLED: 'true' } });
  realCall = (op, args) => createApiClient({ url: t.issuer, token: t.token }).call(op, args);
  const created = await t.api('POST', '/users', {
    body: { email: PERSON_EMAIL, display_name: PERSON_NAME },
  });
  expect(created.status).toBeLessThan(300);
  personId = created.body.id;
});

afterAll(async () => {
  await t.close();
});

describe('selected runs from the web', () => {
  it('runs the selection in list order, removes what succeeded, leaves the list unlocked', async () => {
    await reset();
    const a = await stage(action('createGroup', { body: { name: 'run-alpha' } }));
    const b = await stage(
      action('grantMembership', { params: { userId: personId, groupId: 'run-alpha' } }),
    );
    const other = await stage(action('createGroup', { body: { name: 'run-left-out' } }));
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: true });

    const result = await run({ selections: selectionsFor([a, b]) });
    expect(result.status).toBe('ran');
    expect(result.executed.map((/** @type {any} */ e) => e.id)).toEqual([a.id, b.id]);
    expect(await groupExists('run-alpha')).toBe(true);
    expect(await groupExists('run-left-out')).toBe(false);

    const after = await state();
    expect(after.listLocked).toBe(false);
    expect(after.commitList.map((/** @type {any} */ e) => e.id)).toEqual([other.id]);
  });

  it('a changed hash runs nothing', async () => {
    await reset();
    const a = await stage(action('createGroup', { body: { name: 'hash-group' } }));
    const result = await run({
      selections: [{ id: a.id, hash: 'f'.repeat(64) }],
    });
    expect(result.status).toBe('changed');
    expect(result.changed).toEqual([a.id]);
    expect(await groupExists('hash-group')).toBe(false);
    expect((await state()).commitList).toHaveLength(1);
  });

  it('a removed entry runs nothing and says which one', async () => {
    await reset();
    const a = await stage(action('createGroup', { body: { name: 'gone-group' } }));
    const b = await stage(action('createGroup', { body: { name: 'kept-group' } }));
    const removed = await removeDbMcpEntry(t.pool, { userId: t.adminId, entryId: a.id });
    expect(removed.ok).toBe(true);
    const result = await run({ selections: selectionsFor([a, b]) });
    expect(result.status).toBe('changed');
    expect(result.changed).toEqual([a.id]);
    expect(await groupExists('kept-group')).toBe(false);
  });

  it('an entry staged after the selection is not run and does not block the run', async () => {
    await reset();
    const a = await stage(action('createGroup', { body: { name: 'before-run' } }));
    const selection = selectionsFor([a]);
    const late = await stage(action('createGroup', { body: { name: 'after-run' } }));
    const result = await run({ selections: selection });
    expect(result.status).toBe('ran');
    expect(await groupExists('before-run')).toBe(true);
    expect(await groupExists('after-run')).toBe(false);
    expect((await state()).commitList.map((/** @type {any} */ e) => e.id)).toEqual([late.id]);
  });

  it('a dependency left out stops the whole run and names the entry', async () => {
    await reset();
    const make = await stage(action('createGroup', { body: { name: 'needs-group' } }));
    const grant = await stage(
      action('grantMembership', { params: { userId: personId, groupId: 'needs-group' } }),
    );
    const result = await run({ selections: selectionsFor([grant]) });
    expect(result.status).toBe('checks');
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0].reasons.map((/** @type {any} */ r) => reasonText(r))).toEqual([
      'Group needs-group does not exist',
      'needs entry #1, which is not selected',
    ]);
    expect(await groupExists('needs-group')).toBe(false);
    expect((await state()).commitList.map((/** @type {any} */ e) => e.id)).toEqual([
      make.id,
      grant.id,
    ]);
  });

  it('a selection that holds its dependency runs both', async () => {
    await reset();
    const make = await stage(action('createGroup', { body: { name: 'dep-group' } }));
    const grant = await stage(
      action('grantMembership', { params: { userId: personId, groupId: 'dep-group' } }),
    );
    const result = await run({ selections: selectionsFor([make, grant]) });
    expect(result.status).toBe('ran');
    expect(result.executed).toHaveLength(2);
    const { rows } = await t.pool.query(
      `SELECT 1 FROM user_groups ug JOIN groups g ON g.id = ug.group_id
        WHERE g.name = 'dep-group' AND ug.user_id = $1`,
      [personId],
    );
    expect(rows).toHaveLength(1);
  });

  it('a failure part way stops there: the earlier entries leave, the failed one and the rest stay', async () => {
    await reset();
    const first = await stage(action('createGroup', { body: { name: 'part-one' } }));
    const second = await stage(action('createGroup', { body: { name: 'part-two' } }));
    const third = await stage(action('createGroup', { body: { name: 'part-three' } }));
    const failing = (/** @type {any} */ op, /** @type {any} */ args) => {
      if (op.operationId === 'createGroup' && args.body.name === 'part-two') {
        throw new Error('injected failure');
      }
      return realCall(op, args);
    };
    const result = await run({
      selections: selectionsFor([first, second, third]),
      callApi: failing,
    });
    expect(result.status).toBe('partial');
    expect(result.executed.map((/** @type {any} */ e) => e.id)).toEqual([first.id]);
    expect(result.failed?.id).toBe(second.id);
    expect(result.failed?.error).toBe('injected failure');
    expect(result.notRun).toBe(1);
    expect(await groupExists('part-three')).toBe(false);
    const after = await state();
    expect(after.commitList.map((/** @type {any} */ e) => e.id)).toEqual([second.id, third.id]);
    expect(after.listLocked).toBe(false);
  });

  it('writes an audit row with ids and counts, and no personal data', async () => {
    await reset();
    const a = await stage(action('createGroup', { body: { name: 'audit-group' } }));
    await run({ selections: selectionsFor([a]) });
    const { rows } = await t.pool.query(
      "SELECT details FROM audit_events WHERE action = 'mcp.commit_run' ORDER BY id DESC LIMIT 1",
    );
    expect(rows[0].details).toMatchObject({ selected: 1, executed: 1, executedIds: [a.id] });
    expect(JSON.stringify(rows[0].details)).not.toContain(PERSON_EMAIL);
  });

  it('refuses to delete the account the run is signed in with', async () => {
    await reset();
    const self = await stage(action('deleteUser', { params: { userId: t.adminId } }));
    const result = await run({ selections: selectionsFor([self]) });
    expect(result.status).toBe('checks');
    expect(result.checks[0].reasons.map((/** @type {any} */ r) => reasonText(r))).toEqual([
      'The account you are signed in with cannot be deleted by a run',
    ]);
    const { rowCount } = await t.pool.query('SELECT 1 FROM users WHERE id = $1', [t.adminId]);
    expect(rowCount).toBe(1);
  });
});

describe('staging, removing and clearing during a run', () => {
  it('a manually locked list still refuses a stage at once', async () => {
    await reset();
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: true });
    const started = Date.now();
    const res = await stageDbMcpAction(t.pool, {
      userId: t.adminId,
      action: action('createGroup', { body: { name: 'locked-out' } }),
      waitMs: 5000,
    });
    expect(res).toEqual({ ok: false, reason: 'locked' });
    expect(Date.now() - started).toBeLessThan(2000);
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
  });

  it('a stage that arrives during a run joins the list afterwards, and is not run by it', async () => {
    await reset();
    const a = await stage(action('createGroup', { body: { name: 'slow-run' } }));
    const selection = selectionsFor([a]);

    // The run holds the row for about a second while its one call is slow.
    const slowCall = async (/** @type {any} */ op, /** @type {any} */ args) => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return realCall(op, args);
    };
    const running = run({ selections: selection, callApi: slowCall });
    await new Promise((resolve) => setTimeout(resolve, 200));

    const started = Date.now();
    const staged = await stageDbMcpAction(t.pool, {
      userId: t.adminId,
      action: action('createGroup', { body: { name: 'joined-later' } }),
    });
    const waited = Date.now() - started;
    const result = await running;

    expect(result.status).toBe('ran');
    expect(staged.ok).toBe(true);
    expect(waited).toBeGreaterThan(300); // it waited for the run, it was not refused
    expect(await groupExists('joined-later')).toBe(false);
    const after = await state();
    expect(after.commitList.map((/** @type {any} */ e) => e.body?.name)).toEqual(['joined-later']);
  });

  it('a removal during a run waits for it and then removes', async () => {
    await reset();
    const a = await stage(action('createGroup', { body: { name: 'to-run' } }));
    const b = await stage(action('createGroup', { body: { name: 'to-remove' } }));
    const slowCall = async (/** @type {any} */ op, /** @type {any} */ args) => {
      await new Promise((resolve) => setTimeout(resolve, 800));
      return realCall(op, args);
    };
    const running = run({ selections: selectionsFor([a]), callApi: slowCall });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const removed = await removeDbMcpEntry(t.pool, { userId: t.adminId, entryId: b.id });
    await running;
    expect(removed).toMatchObject({ ok: true });
    expect((await state()).commitList).toEqual([]);
  });

  it('a stage gives up with busy after the wait, and nothing is staged', async () => {
    await reset();
    const a = await stage(action('createGroup', { body: { name: 'very-slow' } }));
    let release = () => {};
    const held = new Promise((resolve) => {
      release = () => resolve(null);
    });
    // Only the mutative call waits; the checks (GET) answer at once.
    const hanging = async (/** @type {any} */ op, /** @type {any} */ args) => {
      if (op.method === 'get') return realCall(op, args);
      await held;
      return realCall(op, args);
    };
    const running = run({ selections: selectionsFor([a]), callApi: hanging });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const res = await stageDbMcpAction(t.pool, {
      userId: t.adminId,
      action: action('createGroup', { body: { name: 'never' } }),
      waitMs: 400,
    });
    expect(res).toEqual({ ok: false, reason: 'busy' });
    release();
    await running;
    expect((await state()).commitList).toEqual([]);
  });

  it('a clear during a run waits and then clears; a clear of an unlocked list works', async () => {
    await reset();
    const a = await stage(action('createGroup', { body: { name: 'clear-run' } }));
    const slowCall = async (/** @type {any} */ op, /** @type {any} */ args) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return realCall(op, args);
    };
    const running = run({ selections: selectionsFor([a]), callApi: slowCall });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const clearing = clearDbMcpCommitList(t.pool, { userId: t.adminId });
    const runResult = await running;
    const cleared = await clearing;
    expect(runResult.status).toBe('ran');
    expect(cleared).toEqual({ ok: true });
    expect((await state()).commitList).toEqual([]);
  });
});

describe('selection values', () => {
  it('round-trip through the hash the checkbox carries', () => {
    const item = { id: 'c-x-1', ...action('rotateKeys') };
    expect(selectionValue(item)).toBe(`c-x-1:${entryHash(item)}`);
  });
});

describe('locks, limits and the pool', () => {
  it('the account a run is signed in with is refused however it is named', async () => {
    for (const ref of [t.adminId.toUpperCase(), ADMIN_EMAIL]) {
      await reset();
      const self = await stage(action('deleteUser', { params: { userId: ref } }));
      const result = await run({ selections: selectionsFor([self]) });
      expect(result.status, ref).toBe('checks');
      expect(
        result.checks[0].reasons.map((/** @type {any} */ r) => reasonText(r)),
        ref,
      ).toEqual(['The account you are signed in with cannot be deleted by a run']);
    }
    const { rowCount } = await t.pool.query('SELECT 1 FROM users WHERE id = $1', [t.adminId]);
    expect(rowCount).toBe(1);
  });

  it('a row locked by another transaction answers busy at once and keeps no connection waiting', async () => {
    await reset();
    const holder = await t.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM mcp_state WHERE user_id = $1 FOR UPDATE', [t.adminId]);
      const started = Date.now();
      expect(await setDbMcpLock(t.pool, { userId: t.adminId, locked: true, waitMs: 300 })).toEqual({
        ok: false,
        busy: true,
      });
      expect(
        await setDbMcpFixedTime(t.pool, { userId: t.adminId, minutes: 15, waitMs: 300 }),
      ).toEqual({ ok: false, busy: true });
      const exec = await executeDbMcpCommitList(t.pool, {
        userId: t.adminId,
        callApi: realCall,
        opsById,
      });
      expect(exec).toMatchObject({ ok: false, busy: true });
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    // Nothing was held back: the pool still serves, and the lock works once the row is free.
    expect((await setDbMcpLock(t.pool, { userId: t.adminId, locked: true })).ok).toBe(true);
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
  });

  it('a stage is refused with a clear reason at the 200-entry cap', async () => {
    await reset();
    const full = Array.from({ length: 200 }, (_, i) => ({
      id: `c-full-${i}`,
      operationId: 'rotateKeys',
      params: {},
      body: undefined,
    }));
    await t.pool.query('UPDATE mcp_state SET commit_list = $1::jsonb WHERE user_id = $2', [
      JSON.stringify(full),
      t.adminId,
    ]);
    const res = await stageDbMcpAction(t.pool, {
      userId: t.adminId,
      action: action('rotateKeys'),
    });
    expect(res).toEqual({ ok: false, reason: 'full' });
    await reset();
  });

  it('deleting a user waits at most about two seconds for a row another transaction holds', async () => {
    const victim = await t.api('POST', '/users', { body: { email: 'lock.victim@example.org' } });
    expect(victim.status).toBeLessThan(300);
    const holder = await t.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [victim.body.id]);
      const started = Date.now();
      const res = await t.api('DELETE', `/users/${victim.body.id}`);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(Date.now() - started).toBeLessThan(8000);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  }, 20000);
});

describe('runs: the signed-in account is refused however it is named, and internal reads', () => {
  it('refuses a delete named by an address an earlier entry of the same run gave the account', async () => {
    await reset();
    const renamed = 'renamed.admin.run@example.org';
    const a = await stage(
      action('updateUser', { params: { userId: t.adminId }, body: { email: renamed } }),
    );
    const b = await stage(action('deleteUser', { params: { userId: renamed } }));
    try {
      const result = await run({ selections: selectionsFor([a, b]) });
      expect(result.status).toBe('partial');
      expect(result.executed.map((/** @type {any} */ e) => e.id)).toEqual([a.id]);
      expect(result.failed?.id).toBe(b.id);
      expect(result.failed?.error).toMatch(/cannot be deleted by a run/);
      // The account is still there.
      const still = await realCall(opsById.get('getUser'), { params: { userId: t.adminId } });
      expect(still.status).toBe(200);
    } finally {
      // Put the address back for the tests that follow.
      await realCall(opsById.get('updateUser'), {
        params: { userId: t.adminId },
        body: { email: ADMIN_EMAIL },
      });
      await reset();
    }
  });

  it('an internal read is not audited, and a client read still is', async () => {
    const router = createAdminRouter({
      config: t.config,
      pool: t.pool,
      getClients: () => [],
      getProvider: () => t.holder.current,
      reloadKeys: t.holder.reload,
    });
    const localFetch = createLocalAdminFetch(router, `${t.issuer}/admin/api/v1`);
    const admin = {
      userId: t.adminId,
      user: { id: t.adminId },
      tokenId: 'internal',
      token: { label: 'test' },
    };
    const inProcess = (/** @type {any} */ op, /** @type {any} */ args) =>
      createApiClient({ url: t.issuer, fetch: localFetch, admin }).call(op, args);
    const count = async () =>
      Number(
        (
          await t.pool.query(
            "SELECT count(*)::int AS n FROM audit_events WHERE action = 'admin.getUser'",
          )
        ).rows[0].n,
      );
    const getUser = opsById.get('getUser');
    const before = await count();
    const internal = await inProcess(getUser, { params: { userId: personId }, internal: true });
    expect(internal.status).toBe(200);
    expect(await count()).toBe(before);
    const client = await inProcess(getUser, { params: { userId: personId } });
    expect(client.status).toBe(200);
    expect(await count()).toBe(before + 1);
  });
});
