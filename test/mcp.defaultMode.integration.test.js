import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { setMcpIdentityMode, getMcpIdentitySettings } from '../src/mcp/identity.js';
import { ADMIN_EMAIL, startAdmin } from './helpers/admin.js';
import { browser, POST_LOGOUT, REDIRECT } from './helpers/harness.js';
import { csrfToken, seal } from '../src/web/sealed.js';

// The default identity mode of a new credential (docs/mcp-unlinkable-identities.md, "Default mode").
// An OAuth client and an admin token used through an MCP client start in `ref_only`; the API and
// the CLI keep `open` for an admin token without a chosen mode.

const BIN = new URL('../bin/tunnus-mcp.js', import.meta.url).pathname;
const SID = 'default-mode-sid';
const BODY_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {string} */
let cookie;
/** @type {string} */
let csrf;

beforeAll(async () => {
  // The first-party client 'rp' signs in for the hosted MCP address: it must list that address
  // (a first-party client reaches Tunnus's own MCP only when it lists it; see docs/deployment.md).
  t = await startAdmin({
    schema: 'mcp_default_mode_it',
    env: { MCP_ENABLED: 'true' },
    clients: (issuer) => [
      {
        client_id: 'rp',
        client_secret: 'rp-secret',
        redirect_uris: [REDIRECT],
        post_logout_redirect_uris: [POST_LOGOUT],
        token_endpoint_auth_method: 'client_secret_post',
        first_party: true,
        always_include_groups: true,
        allowed_resources: [`${issuer}/mcp`],
      },
    ],
  });
  cookie = `tunnus_account=${seal(t.config.keyEncryptionSecret, 'account-session', {
    userId: t.adminId,
    sid: SID,
    exp: Date.now() + 60 * 60 * 1000,
  })}`;
  csrf = csrfToken(t.config.keyEncryptionSecret, SID);
});

afterAll(async () => {
  await t?.close();
});

/** A real authorization-code sign-in of the admin, with the mcp scope and the hosted resource. */
async function oauthToken() {
  const b = browser();
  const { page, verifier, state } = await t.startAuth(b, {
    scope: 'openid email profile phone mcp',
    resource: `${t.issuer}/mcp`,
  });
  const path = t.interactionPath(page.body);
  const before = t.mails.length;
  await b.post(`${t.origin}${path}/email`, { email: ADMIN_EMAIL });
  await vi.waitFor(() => expect(t.mails.length).toBe(before + 1));
  const done = await b.post(`${t.origin}${path}/code`, {
    code: /** @type {any} */ (t.mails.at(-1)).code,
  });
  const tokens = await t.exchange(done.finalUrl, verifier, state);
  return /** @type {string} */ (tokens.access_token);
}

/**
 * One JSON-RPC message to the hosted endpoint.
 * @param {unknown} body
 * @param {{ token: string, session?: string | null }} opts
 */
async function rpc(body, { token, session = null }) {
  /** @type {Record<string, string>} */
  const headers = { ...BODY_HEADERS, authorization: `Bearer ${token}` };
  if (session) headers['mcp-session-id'] = session;
  const res = await fetch(`${t.issuer}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { headers: res.headers, body: /** @type {any} */ (await res.json()) };
}

let rpcId = 0;

/** @param {{ token: string }} opts */
async function initialize({ token }) {
  const res = await rpc(
    {
      jsonrpc: '2.0',
      id: ++rpcId,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'default-mode-it', version: '0.0.0' },
      },
    },
    { token },
  );
  return /** @type {string | null} */ (res.headers.get('mcp-session-id'));
}

/** @param {{ token: string, session: string | null }} opts */
async function toolNames({ token, session }) {
  const res = await rpc(
    { jsonrpc: '2.0', id: ++rpcId, method: 'tools/list', params: {} },
    { token, session },
  );
  return /** @type {string[]} */ (res.body.result.tools.map((/** @type {any} */ x) => x.name));
}

/** @param {string} name @param {Record<string, unknown>} args @param {{ token: string, session: string | null }} opts */
async function call(name, args, { token, session }) {
  const res = await rpc(
    { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } },
    { token, session },
  );
  if (res.body.error) throw new Error(JSON.stringify(res.body.error));
  return /** @type {any} */ (res.body.result);
}

/** @param {any} result */
const textOf = (result) => result.content.map((/** @type {any} */ c) => c.text).join('\n');

/** Nothing that names the admin may appear in a restricted answer. */
function expectNoAdmin(/** @type {string} */ text) {
  expect(text).not.toContain(ADMIN_EMAIL);
  expect(text).not.toContain(t.adminId);
  expect(text).not.toContain('Admin Example');
}

describe('a brand-new OAuth client', () => {
  /** @type {string} */
  let token;
  /** @type {string | null} */
  let session;

  beforeAll(async () => {
    token = await oauthToken();
    session = await initialize({ token });
  });

  it('is restricted from the first call: tool list, getMe and listUsers show no name, address or id', async () => {
    const names = await toolNames({ token, session });
    expect(names).not.toContain('createAdminToken');
    expect(names).not.toContain('listAdminTokens');
    const me = await call('getMe', {}, { token, session });
    expect(textOf(me)).toContain('self');
    expectNoAdmin(textOf(me));
    const users = await call('listUsers', { limit: 50 }, { token, session });
    expectNoAdmin(textOf(users));
  });

  it('the same token on the admin API is restricted', async () => {
    const me = await t.api('GET', '/me', { token });
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe('self');
    expect(me.body.identity_mode).toBe('ref_only');
    const users = await t.api('GET', '/users?limit=50', { token });
    expect(users.status).toBe(200);
    expectNoAdmin(JSON.stringify(users.body));
  });

  it('has no settings row: the default is in code, not stored', async () => {
    const { rows } = await t.pool.query(
      "SELECT 1 FROM mcp_client_settings WHERE auth_kind = 'oauth' AND owner_user_id = $1",
      [t.adminId],
    );
    expect(rows).toHaveLength(0);
    expect(
      await getMcpIdentitySettings(t.pool, {
        ownerUserId: t.adminId,
        authKind: 'oauth',
        authClientKey: 'rp',
      }),
    ).toBe('ref_only');
  });
});

describe('an admin token that never had a mode chosen', () => {
  it('the API answers open for a direct call, and restricted for a call that says it is an MCP client', async () => {
    const direct = await t.api('GET', '/me');
    expect(direct.status).toBe(200);
    expect(direct.body.user.id).toBe(t.adminId);
    expect(direct.body.token.identity_mode).toBe('open');

    const viaHeader = await t.api('GET', '/me', { headers: { 'tunnus-client': 'mcp' } });
    expect(viaHeader.body.user.id).toBe('self');
    expect(viaHeader.body.identity_mode).toBe('ref_only');
  });

  it('the header can only make it stricter: a plain value is open', async () => {
    const other = await t.api('GET', '/me', { headers: { 'tunnus-client': 'something-else' } });
    expect(other.body.user.id).toBe(t.adminId);
  });

  it('hosted /mcp is restricted from the first call', async () => {
    const session = await initialize({ token: t.token });
    const me = await call('getMe', {}, { token: t.token, session });
    expect(textOf(me)).toContain('self');
    expectNoAdmin(textOf(me));
    expect(await toolNames({ token: t.token, session })).not.toContain('createAdminToken');
  });

  it('a local stdio program is restricted from its first call', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tunnus-default-mode-'));
    const child = spawn(process.execPath, [BIN], {
      env: {
        ...process.env,
        TUNNUS_URL: t.issuer,
        TUNNUS_ADMIN_TOKEN: t.token,
        TUNNUS_MCP_STATE: join(dir, 'mcp.json'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const lines = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'stdio-it', version: '0' },
        },
      },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'getMe', arguments: {} } },
    ];
    child.stdin.end(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    await new Promise((resolve) => child.once('exit', resolve));
    expect(stderr).not.toContain('could not read the identity mode');
    const answers = stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const listed = answers
      .find((a) => a.id === 2)
      .result.tools.map((/** @type {any} */ x) => x.name);
    expect(listed).not.toContain('createAdminToken');
    expect(listed).not.toContain('listAdminTokens');
    const me = answers.find((a) => a.id === 3).result;
    expect(textOf(me)).toContain('self');
    expectNoAdmin(textOf(me));
    // Nothing is staged here, so the state file may not exist; if it does, it names no one.
    if (existsSync(join(dir, 'mcp.json'))) {
      expect(readFileSync(join(dir, 'mcp.json'), 'utf8')).not.toContain(ADMIN_EMAIL);
    }
  }, 30_000);

  it('tunnus mcp commit sends the MCP header with an entry that has an identity record, and runs it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tunnus-default-mode-commit-'));
    const statePath = join(dir, 'mcp.json');
    const entry = {
      id: 'entry-1',
      operationId: 'getMe',
      command: 'whoami',
      summary: 'Get me',
      method: 'get',
      path: '/me',
      params: {},
      body: undefined,
      stagedAt: '2026-12-27T00:00:00.000Z',
      stagedBy: null,
      identity: {
        session: 'hash',
        sessionKey: 'SESSION-KEY-1',
        params: {},
        body: undefined,
        labels: {},
      },
    };
    writeFileSync(
      statePath,
      JSON.stringify({ mode: 'commit-list', listLocked: true, commitList: [entry] }, null, 2),
    );
    /** @type {{ tunnusClient: string | null, session: string | null }[]} */
    const seen = [];
    const code = await main(['mcp', 'commit', '--yes'], {
      env: { TUNNUS_URL: t.issuer, TUNNUS_ADMIN_TOKEN: t.token, TUNNUS_MCP_STATE: statePath },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      isTTY: false,
      fetch: (/** @type {any} */ url, /** @type {any} */ init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          tunnusClient: headers.get('tunnus-client'),
          session: headers.get('tunnus-identity-session'),
        });
        return fetch(url, init);
      },
    });
    expect(code).toBe(0);
    expect(seen).toEqual([{ tunnusClient: 'mcp', session: 'SESSION-KEY-1' }]);
    expect(JSON.parse(readFileSync(statePath, 'utf8')).commitList).toHaveLength(0);
  });

  it('an entry without an identity record gets no MCP header', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tunnus-default-mode-plain-'));
    const statePath = join(dir, 'mcp.json');
    writeFileSync(
      statePath,
      JSON.stringify({
        mode: 'commit-list',
        listLocked: true,
        commitList: [
          {
            id: 'plain-1',
            operationId: 'getMe',
            command: 'whoami',
            summary: 'Get me',
            method: 'get',
            path: '/me',
            params: {},
            body: undefined,
            stagedAt: '2026-12-27T00:00:00.000Z',
            stagedBy: null,
          },
        ],
      }),
    );
    /** @type {(string | null)[]} */
    const seen = [];
    await main(['mcp', 'commit', '--yes'], {
      env: { TUNNUS_URL: t.issuer, TUNNUS_ADMIN_TOKEN: t.token, TUNNUS_MCP_STATE: statePath },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      isTTY: false,
      fetch: (/** @type {any} */ url, /** @type {any} */ init) => {
        seen.push(new Headers(init?.headers).get('tunnus-client'));
        return fetch(url, init);
      },
    });
    expect(seen).toEqual([null]);
  });
});

describe('a chosen open mode works everywhere', () => {
  beforeAll(async () => {
    await setMcpIdentityMode(
      t.pool,
      { ownerUserId: t.adminId, authKind: 'admin_token', authClientKey: await tokenRowId() },
      'open',
    );
  });

  it('REST, the header and hosted /mcp all show the real names', async () => {
    const direct = await t.api('GET', '/me', { headers: { 'tunnus-client': 'mcp' } });
    expect(direct.body.user.id).toBe(t.adminId);
    const session = await initialize({ token: t.token });
    const users = await call('listUsers', { limit: 50 }, { token: t.token, session });
    expect(textOf(users)).toContain(ADMIN_EMAIL);
  });
});

/** The id of the admin's bootstrap token. */
async function tokenRowId() {
  const { rows } = await t.pool.query('SELECT id FROM admin_tokens WHERE user_id = $1 LIMIT 1', [
    t.adminId,
  ]);
  return String(rows[0].id);
}

describe('revoking an app and connecting again', () => {
  it('a revoked app starts again in refs only', async () => {
    // The OAuth client was open by choice above, through its own row.
    await setMcpIdentityMode(
      t.pool,
      { ownerUserId: t.adminId, authKind: 'oauth', authClientKey: 'rp' },
      'open',
    );
    const { rows: before } = await t.pool.query(
      "SELECT 1 FROM mcp_client_settings WHERE auth_kind = 'oauth' AND auth_client_key = 'rp'",
    );
    expect(before).toHaveLength(1);

    const revoke = await fetch(`${t.issuer}/account/apps/revoke`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, clientId: 'rp' }),
      redirect: 'manual',
    });
    expect(revoke.status).toBe(302);

    const { rows: after } = await t.pool.query(
      "SELECT 1 FROM mcp_client_settings WHERE auth_kind = 'oauth' AND auth_client_key = 'rp'",
    );
    expect(after).toHaveLength(0);

    const token = await oauthToken();
    const me = await t.api('GET', '/me', { token });
    expect(me.body.user.id).toBe('self');
    expect(me.body.identity_mode).toBe('ref_only');
  });
});
