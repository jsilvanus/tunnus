import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { createMcpHttpApp } from '../src/mcp/http.js';
import { createRemoteTokenResolver } from '../src/mcp/remote.js';
import {
  addMcpPseudonym,
  ensureMcpIdentitySubject,
  hashIdentitySession,
  setMcpIdentityMode,
} from '../src/mcp/identity.js';
import { startAdmin } from './helpers/admin.js';

// The local program over HTTP (bin/tunnus-mcp.js --http) against the real admin API. The API maps and
// projects; the program only restricts its tools, keeps the session key and stages.

const spec = loadSpec();
const LABEL = 'Operator 1';

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {import('node:http').Server} */
let httpServer;
let base = '';
let scope = /** @type {any} */ (null);
/** @type {any} */
let state;
let rpcId = 0;

/**
 * @param {unknown} body
 * @param {string | null} session
 */
async function post(body, session) {
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${t.token}`,
  };
  if (session) headers['mcp-session-id'] = session;
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, headers: res.headers, body: /** @type {any} */ (await res.json()) };
}

/** @returns {Promise<string>} */
async function initialize() {
  const res = await post(
    {
      jsonrpc: '2.0',
      id: ++rpcId,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'local-it', version: '0' },
      },
    },
    null,
  );
  const session = res.headers.get('mcp-session-id');
  if (!session) throw new Error('no Mcp-Session-Id on initialize');
  return session;
}

/**
 * @param {string} session
 * @param {string} name
 * @param {Record<string, unknown>} [args]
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

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_local_it', env: { MCP_ENABLED: 'true' } });
  const tokenId = /** @type {string} */ (
    (await t.pool.query('SELECT id FROM admin_tokens WHERE user_id = $1', [t.adminId])).rows[0].id
  );
  scope = { ownerUserId: t.adminId, authKind: 'admin_token', authClientKey: tokenId };
  const created = await t.api('POST', '/users', {
    body: { email: 'local.person@example.org', display_name: 'Local Person' },
  });
  expect(created.status).toBe(201);
  await setMcpIdentityMode(t.pool, scope, 'pseudo_ref');
  const subject = await ensureMcpIdentitySubject(t.pool, scope, created.body.id);
  await addMcpPseudonym(t.pool, {
    ownerUserId: t.adminId,
    subjectId: subject.id,
    pseudonym: LABEL,
  });

  state = { mode: 'commit-list', listLocked: false, commitList: [] };
  const app = createMcpHttpApp({
    spec,
    url: t.issuer,
    resolveTokenUser: createRemoteTokenResolver({ url: t.issuer }),
    remoteIdentity: true,
    state,
  });
  httpServer = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
  const address = /** @type {import('node:net').AddressInfo} */ (httpServer.address());
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  if (t) await t.close();
});

describe('the local program over HTTP, in pseudo_ref', () => {
  it('lists the restricted tools, with self and the exact values in the people line', async () => {
    const session = await initialize();
    const res = await post({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/list' }, session);
    const names = res.body.result.tools.map((/** @type {any} */ tool) => tool.name);
    expect(names).not.toContain('listAdminTokens');
    expect(names).toContain('listPseudonyms');
    const deleteUser = res.body.result.tools.find(
      (/** @type {any} */ tool) => tool.name === 'deleteUser',
    );
    expect(deleteUser.description).toContain(
      'People are `self`, an exact value from listPseudonyms',
    );
  });

  it('stages with the session of the client, keeps the key in the entry, and shows refs only in that session', async () => {
    state.commitList = [];
    const sessionA = await initialize();
    const listed = await call(sessionA, 'listUsers', {});
    const refItem = listed.structuredContent.items.find((/** @type {any} */ item) =>
      String(item.id).startsWith('ref:'),
    );
    expect(refItem).toBeTruthy();
    const ref = refItem.id;

    const byLabel = await call(sessionA, 'updateUser', {
      userId: `pseudo:${LABEL}`,
      body: { title: 'By Label' },
    });
    expect(byLabel.isError).toBeFalsy();
    const byRef = await call(sessionA, 'updateUser', { userId: ref, body: { title: 'By Ref' } });
    expect(byRef.isError).toBeFalsy();

    expect(state.commitList).toHaveLength(2);
    for (const entry of state.commitList) {
      expect(entry.identity.session).toBe(hashIdentitySession(sessionA));
      expect(entry.identity.sessionKey).toBe(sessionA);
      expect(entry.identity.labels).toEqual({});
    }
    expect(state.commitList[0].params.userId).toBe(`pseudo:${LABEL}`);

    const own = await call(sessionA, 'getCommitList', {});
    const ownText = textOf(own);
    expect(ownText).toContain(`pseudo:${LABEL}`);
    expect(ownText).toContain(ref);
    expect(ownText).not.toContain(sessionA);

    // Another session of the same client cannot read the reference it was given.
    const sessionB = await initialize();
    const other = await call(sessionB, 'getCommitList', {});
    const otherText = textOf(other);
    expect(otherText).toContain(`pseudo:${LABEL}`);
    expect(otherText).not.toContain(ref);
    expect(otherText).not.toContain(sessionA);
    expect(otherText).not.toContain(hashIdentitySession(sessionA));
    expect(otherText).toContain('redacted');
    // An unknown session key gets no reference of this session either.
    const stray = await call(sessionB, 'updateUser', { userId: ref, body: { title: 'x' } });
    expect(stray.isError).toBe(true);
  });

  it('refuses to execute the commit list in a restricted mode, and never runs a direct window', async () => {
    const session = await initialize();
    const exec = await call(session, 'executeCommitList', {});
    expect(exec.isError).toBe(true);
    expect(textOf(exec)).toContain('disabled');
    expect(state.commitList.length).toBeGreaterThan(0);
  });
});
