import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { loadSpec } from '../src/admin/spec.js';
import { audit } from '../src/audit.js';
import { clientOperations } from '../src/client/operations.js';
import {
  clearDbMcpCommitList,
  executeDbMcpCommitList,
  getDbMcpState,
  setDbMcpLock,
  stageDbMcpAction,
} from '../src/mcp/dbState.js';
import {
  addMcpPseudonym,
  createMcpIdentityRefForSubject,
  createMcpIdentitySubject,
  setMcpIdentityMode,
} from '../src/mcp/identity.js';
import { createMcpServer } from '../src/mcp/server.js';
import { seal } from '../src/web/sealed.js';
import { startAdmin } from './helpers/admin.js';
import { internalCall } from './helpers/internalCall.js';

const spec = loadSpec();
const opsById = new Map(clientOperations(spec).map((o) => [o.operationId, o]));
const PERSON_EMAIL = 'pseudo.person@example.org';
const PERSON_NAME = 'Private Person';

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {string} */
let tokenId;
/** @type {{ ownerUserId: string, authKind: 'admin_token', authClientKey: string }} */
let scope;
/** @type {string} */
let personId;

/**
 * The MCP session of this test's client: the `Mcp-Session-Id` that the last `initialize` answered.
 * References work only with it (docs/mcp-unlinkable-identities.md, sessions).
 * @type {string | null}
 */
let sessionId = null;

/**
 * One JSON-RPC request to the hosted endpoint, with the admin token and the session header.
 * @param {string} method
 * @param {Record<string, unknown>} params
 * @param {string | null} [token]
 */
async function rpc(method, params, token = t.token) {
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (sessionId && method !== 'initialize') headers['mcp-session-id'] = sessionId;
  const res = await fetch(`${t.issuer}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (method === 'initialize') sessionId = res.headers.get('mcp-session-id');
  return { status: res.status, body: /** @type {any} */ (await res.json()) };
}

/** Start this test's MCP session (`initialize`). */
async function startSession() {
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'app-integration-test', version: '0.0.0' },
  });
}

/**
 * Call one MCP tool over POST /mcp. Returns the tool result (with isError on refusals).
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 */
async function callTool(name, args = {}) {
  const { body } = await rpc('tools/call', { name, arguments: args });
  if (body.error) throw new Error(JSON.stringify(body.error));
  return /** @type {any} */ (body.result);
}

/** @param {any} result */
const textOf = (result) => result.content.map((/** @type {any} */ c) => c.text).join('\n');

/** The subject that stands for the person in this owner's directory. */
async function personSubjectId() {
  const { rows } = await t.pool.query(
    'SELECT id FROM mcp_identity_subjects WHERE owner_user_id = $1 AND tunnus_user_id = $2',
    [t.adminId, personId],
  );
  return /** @type {string} */ (rows[0].id);
}

/** Put the admin token's MCP client into an identity mode (open is the default). */
const setMode = (/** @type {'open' | 'pseudo_ref' | 'ref_only'} */ mode) =>
  setMcpIdentityMode(t.pool, scope, mode);

/** Clear the commit list and lock, so each commit-list test starts from the same state. */
async function resetList() {
  await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
  await clearDbMcpCommitList(t.pool, { userId: t.adminId });
  await t.pool.query('UPDATE mcp_state SET fixed_time_until = NULL WHERE user_id = $1', [
    t.adminId,
  ]);
}

const STAGED_ACTION = {
  operationId: 'updateUser',
  command: 'user update',
  summary: 'Update a user',
  method: 'patch',
  path: '/users/{userId}',
  params: { userId: '00000000-0000-4000-8000-000000000001' },
  body: { display_name: 'Staged' },
};

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_app_it', env: { MCP_ENABLED: 'true' } });
  tokenId = /** @type {string} */ (
    (await t.pool.query('SELECT id FROM admin_tokens WHERE user_id = $1', [t.adminId])).rows[0].id
  );
  scope = { ownerUserId: t.adminId, authKind: 'admin_token', authClientKey: tokenId };
  const created = await t.api('POST', '/users', {
    body: { email: PERSON_EMAIL, display_name: PERSON_NAME },
  });
  expect(created.status).toBeLessThan(300);
  personId = created.body.id;
});

afterAll(async () => {
  await t.close();
});

describe.each(['pseudo_ref', 'ref_only'])('restricted identity mode %s over POST /mcp', (mode) => {
  beforeAll(async () => {
    await setMode(/** @type {any} */ (mode));
    await startSession();
  });
  afterAll(async () => {
    await setMode('open');
  });

  // FIX 1: the identity projection used to run twice (MCP server, then admin router), so every
  // person in a list came back as "redacted" and a valid pseudo: reference was refused.
  it('lists people with their representation, not "redacted"', async () => {
    const result = await callTool('listUsers', {});
    expect(result.isError).toBeFalsy();
    const ids = result.structuredContent.items.map((/** @type {any} */ i) => i.id);
    expect(ids.length).toBeGreaterThan(1);
    for (const id of ids) {
      expect(id).not.toBe('redacted');
      // A listing gives references of this session, or `self` for the owner.
      expect(id).toMatch(/^(ref:|self$)/);
    }
    const text = textOf(result);
    expect(text).not.toContain(personId);
    expect(text).not.toContain(PERSON_EMAIL);
    expect(text).not.toContain(PERSON_NAME);
  });

  it('getUser accepts each reference that listUsers returned', async () => {
    const list = await callTool('listUsers', {});
    for (const item of list.structuredContent.items) {
      const user = await callTool('getUser', { userId: item.id });
      expect(user.isError, textOf(user)).toBeFalsy();
      expect(user.structuredContent.id).toBe(item.id);
      const groups = await callTool('listUserGroups', { userId: item.id });
      expect(groups.isError, textOf(groups)).toBeFalsy();
    }
  });

  it('direct HTTP calls to the admin API still get projected identities', async () => {
    const res = await t.api('GET', '/users');
    expect(res.status).toBe(200);
    const ids = res.body.items.map((/** @type {any} */ i) => i.id);
    // The owner is shown as self; everyone else as a label or a reference (docs/mcp-unlinkable-identities.md).
    for (const id of ids) expect(id).toMatch(/^(pseudo|ref):|^self$/);
    expect(JSON.stringify(res.body)).not.toContain(PERSON_EMAIL);
  });

  // FIX 2: free-form audit details must not carry user ids or addresses in restricted mode.
  it('redacts user ids and addresses inside audit details over /mcp and HTTP', async () => {
    await audit(t.pool, {
      actorUserId: t.adminId,
      action: 'test.audit_details',
      targetType: 'group',
      targetId: '1',
      details: {
        user_id: personId,
        email: PERSON_EMAIL,
        nested: { list: [personId, PERSON_EMAIL] },
        note: `changed ${PERSON_EMAIL}`,
      },
    });
    await audit(t.pool, {
      actorUserId: t.adminId,
      action: 'test.audit_target',
      targetType: 'user',
      targetId: personId,
      details: {},
    });

    const viaMcp = await callTool('listAuditEvents', { limit: 100 });
    expect(viaMcp.isError).toBeFalsy();
    const viaHttp = await t.api('GET', '/audit-events?limit=100');
    expect(viaHttp.status).toBe(200);
    for (const text of [textOf(viaMcp), JSON.stringify(viaHttp.body)]) {
      expect(text).toContain('test.audit_details');
      expect(text).not.toContain(personId);
      expect(text).not.toContain(PERSON_EMAIL);
    }
  });

  // createUser with a ref is staged, then executed later. The handler still gets identityScope
  // and identityMode, so the reference links the subject.
  it('stages createUser with a reference and executes it later', async () => {
    const extEmail = `ext.${mode}@example.org`;
    const subject = await createMcpIdentitySubject(t.pool, {
      ownerUserId: t.adminId,
      label: `Ext Person <${extEmail}>`,
    });
    let ref;
    if (mode === 'pseudo_ref') {
      await addMcpPseudonym(t.pool, {
        ownerUserId: t.adminId,
        subjectId: subject.id,
        pseudonym: 'Ext Alias',
      });
      ref = 'pseudo:Ext Alias';
    } else {
      const minted = await createMcpIdentityRefForSubject(t.pool, {
        ownerUserId: t.adminId,
        authKind: 'admin_token',
        authClientKey: tokenId,
        subjectId: subject.id,
      });
      ref = `ref:${minted.handle}`;
    }

    await resetList();
    const staged = await callTool('createUser', { body: { ref } });
    expect(staged.isError, textOf(staged)).toBeFalsy();
    expect(staged.structuredContent.staged).toBe(true);

    await setDbMcpLock(t.pool, { userId: t.adminId, locked: true });
    const result = await executeDbMcpCommitList(t.pool, {
      userId: t.adminId,
      callApi: internalCall(t),
      opsById,
    });
    expect(result.ok, result.ok ? '' : result.error).toBe(true);
    const { rows } = await t.pool.query(
      `SELECT u.email, s.tunnus_user_id FROM mcp_identity_subjects s
         JOIN users u ON u.id = s.tunnus_user_id WHERE s.id = $1`,
      [subject.id],
    );
    expect(rows[0]).toMatchObject({ email: extEmail });
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
  });
});

describe('pseudonyms over POST /mcp (pseudo_ref)', () => {
  beforeAll(async () => {
    await setMode('pseudo_ref');
    await startSession();
    await addMcpPseudonym(t.pool, {
      ownerUserId: t.adminId,
      subjectId: await personSubjectId(),
      pseudonym: 'Person Alias',
    });
  });
  afterAll(async () => {
    await setMode('open');
  });

  it('a valid pseudo: reference works for getUser and listUserGroups', async () => {
    const user = await callTool('getUser', { userId: 'pseudo:Person Alias' });
    expect(user.isError, textOf(user)).toBeFalsy();
    expect(user.structuredContent.id).toBe('pseudo:Person Alias');
    const groups = await callTool('listUserGroups', { userId: 'pseudo:Person Alias' });
    expect(groups.isError, textOf(groups)).toBeFalsy();
    const list = await callTool('listUsers', {});
    // A listing never gives a pseudonym: the person is shown as a reference of this session.
    const ids = list.structuredContent.items.map((/** @type {any} */ i) => i.id);
    expect(ids.some((/** @type {string} */ id) => id.startsWith('pseudo:'))).toBe(false);
    expect(ids.some((/** @type {string} */ id) => id.startsWith('ref:'))).toBe(true);
  });
});

// FIX 4: clearing and the MCP messages.
describe('commit list over POST /mcp (open mode, hosted state)', () => {
  beforeAll(async () => {
    await setMode('open');
    await resetList();
  });
  afterAll(async () => {
    await resetList();
  });

  it('clearCommitList refuses while the list is locked, and clears it once unlocked', async () => {
    await stageDbMcpAction(t.pool, { userId: t.adminId, action: STAGED_ACTION });
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: true });

    const refused = await callTool('clearCommitList');
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/locked/i);
    expect((await getDbMcpState(t.pool, t.adminId)).commitList).toHaveLength(1);

    await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
    const cleared = await callTool('clearCommitList');
    expect(cleared.isError).toBeFalsy();
    expect((await getDbMcpState(t.pool, t.adminId)).commitList).toHaveLength(0);
  });

  it('the web "Clear list" still clears a locked list', async () => {
    await stageDbMcpAction(t.pool, { userId: t.adminId, action: STAGED_ACTION });
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: true });
    await clearDbMcpCommitList(t.pool, { userId: t.adminId });
    const state = await getDbMcpState(t.pool, t.adminId);
    expect(state.commitList).toHaveLength(0);
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
  });

  it('the in-memory state refuses clearCommitList while locked', async () => {
    const state = {
      mode: 'commit-list',
      fixedTimeUntil: null,
      listLocked: true,
      commitList: [{ id: 'c-1', ...STAGED_ACTION, stagedAt: new Date().toISOString() }],
    };
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({
      spec,
      callApi: /** @type {any} */ (async () => ({ status: 200, body: {} })),
      state: /** @type {any} */ (state),
    });
    await server.connect(serverSide);
    const client = new Client({ name: 'memory-test', version: '0.0.0' });
    await client.connect(clientSide);
    const result = /** @type {any} */ (
      await client.callTool({ name: 'clearCommitList', arguments: {} })
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/locked/i);
    expect(state.commitList).toHaveLength(1);
    await client.close();
  });

  it('hosted instructions do not point to the CLI', async () => {
    const { body } = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'instructions-test', version: '0.0.0' },
    });
    expect(body.result.instructions).toBeTruthy();
    expect(body.result.instructions).not.toMatch(/CLI|tunnus mcp/);
  });

  it('hosted staging and execution messages do not point to the CLI', async () => {
    const staged = await callTool('createUser', { body: { email: 'staged.person@example.org' } });
    expect(staged.structuredContent.staged).toBe(true);
    expect(textOf(staged)).not.toMatch(/CLI|tunnus mcp/);

    await resetList();
    const notRunning = await callTool('executeCommitList');
    expect(notRunning.isError).toBe(true);
    expect(textOf(notRunning)).not.toMatch(/CLI|tunnus mcp/);
  });
});

// FIX 3: a staff account (is_admin flag, no admin group) gets the MCP and commit list pages.
describe('web MCP pages for an is_admin-only account', () => {
  it('serves /account/mcp-identities to a user with only the is_admin flag', async () => {
    const created = await t.api('POST', '/users', {
      body: { email: 'flag.admin@example.org', display_name: 'Flag Admin' },
    });
    await t.pool.query('UPDATE users SET is_admin = true WHERE id = $1', [created.body.id]);
    const groups = await t.pool.query(
      `SELECT g.name FROM user_groups ug JOIN groups g ON g.id = ug.group_id WHERE ug.user_id = $1`,
      [created.body.id],
    );
    expect(groups.rows.map((/** @type {any} */ r) => r.name)).not.toContain('admin');

    const cookie = `tunnus_account=${seal(t.config.keyEncryptionSecret, 'account-session', {
      userId: created.body.id,
      sid: 'flag-admin-sid',
      exp: Date.now() + 60 * 60 * 1000,
    })}`;
    const res = await fetch(`${t.issuer}/account/mcp-identities`, {
      headers: { cookie },
      redirect: 'manual',
    });
    expect(res.status).toBe(200);
  });
});
