import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setMcpIdentityMode } from '../src/mcp/identity.js';
import { clearDbMcpCommitList, getDbMcpState, setDbMcpLock } from '../src/mcp/dbState.js';
import { startAdmin } from './helpers/admin.js';

// The hosted /mcp endpoint, over real HTTP: a staged invitation is staged (with or without a window),
// its purpose is hidden in a restricted mode, and executeCommitList leaves it and runs what follows.

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
let rpcId = 0;
const PURPOSE = 'Rota helpers for autumn';

/** @param {unknown} body @param {string | null} [session] */
async function post(body, session = null) {
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${t.token}`,
  };
  if (session) headers['mcp-session-id'] = session;
  const res = await fetch(`${t.issuer}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { headers: res.headers, body: /** @type {any} */ (await res.json()) };
}

/** @returns {Promise<string>} */
async function initialize() {
  const res = await post({
    jsonrpc: '2.0',
    id: ++rpcId,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'it', version: '0' },
    },
  });
  return /** @type {string} */ (res.headers.get('mcp-session-id'));
}

/**
 * @param {string} session @param {string} name @param {Record<string, unknown>} [args]
 */
async function call(session, name, args = {}) {
  const res = await post(
    { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } },
    session,
  );
  if (res.body.error) throw new Error(JSON.stringify(res.body.error));
  return /** @type {any} */ (res.body.result);
}

/** @param {any} result */
const textOf = (result) => result.content.map((/** @type {any} */ c) => c.text).join('\n');

const countInvitations = async () =>
  Number((await t.pool.query('SELECT count(*)::int AS n FROM invitations')).rows[0].n);

/** @param {boolean} windowOn */
async function fresh(windowOn) {
  await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
  await clearDbMcpCommitList(t.pool, { userId: t.adminId });
  await t.pool.query('UPDATE mcp_state SET fixed_time_until = $2::timestamptz WHERE user_id = $1', [
    t.adminId,
    windowOn ? new Date(Date.now() + 15 * 60_000).toISOString() : null,
  ]);
}

const createArgs = {
  body: /** @type {{ purpose: string, groupIds: number[], maxUses: number, days: number }} */ ({
    purpose: PURPOSE,
    groupIds: [],
    maxUses: 1,
    days: 7,
  }),
};

beforeAll(async () => {
  t = await startAdmin({
    schema: 'invitations_hosted_it',
    hostname: 'localhost',
    env: {
      MCP_ENABLED: 'true',
      PASSKEYS_ENABLED: 'true',
      PASSKEY_RP_ID: 'localhost',
      INVITES_ENABLED: 'true',
      INVITE_GROUPS: 'leaders',
    },
  });
  await t.pool.query(
    "INSERT INTO groups (name, description, invitable) VALUES ('leaders', 'leaders', false), ('rota', 'rota', true)",
  );
  const gid = async (/** @type {string} */ name) =>
    Number((await t.pool.query('SELECT id FROM groups WHERE name = $1', [name])).rows[0].id);
  for (const name of ['leaders', 'rota']) {
    await t.pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)', [
      t.adminId,
      await gid(name),
    ]);
  }
  createArgs.body.groupIds = [Number(await gid('rota'))];
});

afterAll(async () => {
  await t?.close();
});

describe('a staged invitation over the hosted /mcp endpoint', () => {
  it('stages it in open mode with no window', async () => {
    await setMcpIdentityMode(
      t.pool,
      {
        ownerUserId: t.adminId,
        authKind: 'admin_token',
        authClientKey: (
          await t.pool.query('SELECT id FROM admin_tokens WHERE user_id = $1', [t.adminId])
        ).rows[0].id,
      },
      'open',
    );
    await fresh(false);
    const session = await initialize();
    const result = await call(session, 'createInvitation', createArgs);
    expect(result.isError ?? false, textOf(result)).toBe(false);
    const state = await getDbMcpState(t.pool, t.adminId);
    expect(state.commitList.map((/** @type {any} */ i) => i.operationId)).toContain(
      'createInvitation',
    );
    expect(await countInvitations()).toBe(0);
  });

  it('stages it, not runs it, while a window is open', async () => {
    await fresh(true);
    const session = await initialize();
    const result = await call(session, 'createInvitation', createArgs);
    expect(result.isError ?? false, textOf(result)).toBe(false);
    const state = await getDbMcpState(t.pool, t.adminId);
    expect(state.commitList.map((/** @type {any} */ i) => i.operationId)).toContain(
      'createInvitation',
    );
    expect(await countInvitations()).toBe(0);
  });

  it('hides the purpose from a restricted session that lists the commit list', async () => {
    await fresh(false);
    const { rows } = await t.pool.query('SELECT id FROM admin_tokens WHERE user_id = $1', [
      t.adminId,
    ]);
    await setMcpIdentityMode(
      t.pool,
      { ownerUserId: t.adminId, authKind: 'admin_token', authClientKey: rows[0].id },
      'ref_only',
    );
    const session = await initialize();
    await call(session, 'createInvitation', createArgs);
    const listed = await call(session, 'getCommitList');
    const text = textOf(listed);
    expect(text).not.toContain(PURPOSE);
    expect(text).toContain('createInvitation');
    await setMcpIdentityMode(
      t.pool,
      { ownerUserId: t.adminId, authKind: 'admin_token', authClientKey: rows[0].id },
      'open',
    );
  });

  it('executeCommitList leaves the invitation and runs the entry after it', async () => {
    await fresh(true);
    const session = await initialize();
    await call(session, 'createInvitation', createArgs);
    await call(session, 'createGroup', {
      body: { name: 'after-invitation', description: 'after', invitable: false },
    });
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: true });
    const result = await call(session, 'executeCommitList');
    expect(result.isError ?? false, textOf(result)).toBe(false);
    expect(textOf(result)).toContain('stay on the list');
    expect(await countInvitations()).toBe(0);
    const group = await t.pool.query("SELECT 1 FROM groups WHERE name = 'after-invitation'");
    expect(group.rowCount).toBe(1);
    const state = await getDbMcpState(t.pool, t.adminId);
    expect(state.commitList.map((/** @type {any} */ i) => i.operationId)).toEqual([
      'createInvitation',
    ]);
  });
});
