import { createPrivateKey, sign as cryptoSign } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { audit } from '../src/audit.js';
import { getActiveKey } from '../src/oidc/keys.js';
import {
  clearDbMcpCommitList,
  getDbMcpState,
  setDbMcpLock,
  stageDbMcpAction,
} from '../src/mcp/dbState.js';
import {
  addMcpPseudonym,
  createMcpIdentityRefForSubject,
  createMcpIdentitySubject,
  ensureMcpIdentitySubjectForOwner,
  setMcpIdentityMode,
} from '../src/mcp/identity.js';
import { csrfToken, seal } from '../src/web/sealed.js';
import { selectionValue } from '../src/mcp/entries.js';
import { startAdmin } from './helpers/admin.js';

// Regression tests for the MCP / commit-list hardening review (privilege escalation, commit
// identity, opaque cursors, audit redaction, ref dedupe, staged-field redaction, fail-closed mode).

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {string} */
let tokenId;
/** @type {string} */
let personId;
const PERSON_EMAIL = 'hardening.person@example.org';
const PERSON_NAME = 'Hardening Person';

/** @param {string} b64 */
const b64url = (b64) => Buffer.from(b64).toString('base64url');

/** @param {string} userId */
async function mcpJwt(userId) {
  const key = await getActiveKey(t.pool, t.config.keyEncryptionSecret);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.kid }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(
    JSON.stringify({
      iss: t.issuer,
      aud: t.config.mcp.resourceUrl,
      sub: userId,
      client_id: 'hardening-mcp-client',
      scope: 'openid mcp',
      iat: now - 5,
      exp: now + 600,
    }),
  );
  const input = `${header}.${payload}`;
  const sig = cryptoSign(
    'RSA-SHA256',
    Buffer.from(input),
    createPrivateKey({ key, format: 'jwk' }),
  );
  return `${input}.${sig.toString('base64url')}`;
}

/**
 * JSON-RPC over POST /mcp with a bearer token (admin token by default).
 * @param {string} method
 * @param {Record<string, unknown>} params
 * @param {string} [token]
 */
async function rpc(method, params, token = t.token) {
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
  };
  if (sessionId && method !== 'initialize') headers['mcp-session-id'] = sessionId;
  const res = await fetch(`${t.issuer}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (method === 'initialize') sessionId = res.headers.get('mcp-session-id');
  return { status: res.status, body: /** @type {any} */ (await res.json().catch(() => ({}))) };
}

/**
 * The MCP session of this test's client (the `Mcp-Session-Id` of the last `initialize`).
 * @type {string | null}
 */
let sessionId = null;

/** Start this test's MCP session (`initialize`): references work only with it. */
async function startSession() {
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'hardening-test', version: '0.0.0' },
  });
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @param {string} [token]
 */
async function callTool(name, args = {}, token = t.token) {
  const { body } = await rpc('tools/call', { name, arguments: args }, token);
  if (body.error) throw new Error(JSON.stringify(body.error));
  return /** @type {any} */ (body.result);
}

/** @param {any} result */
const textOf = (result) => result.content.map((/** @type {any} */ c) => c.text).join('\n');

/** A signed-in web session for a user (the sealed account cookie plus its CSRF token). */
function session(/** @type {string} */ userId) {
  const sid = `hardening-sid-${userId}`;
  const secret = t.config.keyEncryptionSecret;
  return {
    cookie: `tunnus_account=${seal(secret, 'account-session', { userId, sid, exp: Date.now() + 3600_000 })}`,
    csrf: csrfToken(secret, sid),
  };
}

/** POST /account/mcp/commit as a user. */
async function webCommit(/** @type {string} */ userId) {
  const s = session(userId);
  const { rows } = await t.pool.query('SELECT commit_list FROM mcp_state WHERE user_id = $1', [
    userId,
  ]);
  const body = new URLSearchParams({ csrf: s.csrf });
  for (const item of rows[0]?.commit_list ?? []) body.append('select', selectionValue(item));
  return fetch(`${t.issuer}/account/changes/run`, {
    method: 'POST',
    headers: { cookie: s.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'manual',
  });
}

/**
 * The page a run's redirect opens (POST/redirect/GET): the run's result, for the same account.
 * @param {Response} posted @param {string} userId
 */
async function followRun(posted, userId) {
  expect(posted.status).toBe(303);
  const location = posted.headers.get('location') ?? '';
  return fetch(new URL(location, t.issuer), {
    headers: { cookie: session(userId).cookie },
    redirect: 'manual',
  });
}

/**
 * Create a user through the admin API, then set the flags directly.
 * @param {string} email
 * @param {{ isAdmin?: boolean, groupAdmin?: boolean, status?: string }} [opts]
 */
async function makeUser(email, { isAdmin = false, groupAdmin = false, status = 'active' } = {}) {
  const created = await t.api('POST', '/users', {
    body: { email, display_name: email.split('@')[0] },
  });
  expect(created.status).toBe(201);
  const id = /** @type {string} */ (created.body.id);
  await t.pool.query('UPDATE users SET is_admin = $2, status = $3 WHERE id = $1', [
    id,
    isAdmin,
    status,
  ]);
  if (groupAdmin) {
    await t.pool.query("INSERT INTO groups (name) VALUES ('admin') ON CONFLICT (name) DO NOTHING");
    const joined = await t.pool.query(
      `INSERT INTO user_groups (user_id, group_id)
       SELECT $1, id FROM groups WHERE name = 'admin'
       AND NOT EXISTS (SELECT 1 FROM user_groups WHERE user_id = $1 AND group_id = groups.id)`,
      [id],
    );
    expect(joined.rowCount).toBe(1);
  }
  return id;
}

/** This test file's owner scope for the admin token (restricted-mode settings are keyed by it). */
function adminScope() {
  return {
    ownerUserId: t.adminId,
    authKind: /** @type {const} */ ('admin_token'),
    authClientKey: tokenId,
  };
}

/**
 * @param {string} userId
 * @param {any} action
 */
async function stageAndLock(userId, action) {
  await clearDbMcpCommitList(t.pool, { userId });
  await stageDbMcpAction(t.pool, { userId, action });
  await setDbMcpLock(t.pool, { userId, locked: true });
}

/** @param {string} userId */
async function unlock(userId) {
  await setDbMcpLock(t.pool, { userId, locked: false });
  await clearDbMcpCommitList(t.pool, { userId });
}

const UPDATE_USER = (
  /** @type {string} */ userId,
  /** @type {Record<string, unknown>} */ body,
) => ({
  operationId: 'updateUser',
  command: 'users update',
  summary: 'Update a user',
  method: 'patch',
  path: '/users/{userId}',
  params: { userId },
  body,
});

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_hardening_it', env: { MCP_ENABLED: 'true' } });
  tokenId = /** @type {string} */ (
    (await t.pool.query('SELECT id FROM admin_tokens WHERE user_id = $1', [t.adminId])).rows[0].id
  );
  const person = await t.api('POST', '/users', {
    body: { email: PERSON_EMAIL, display_name: PERSON_NAME },
  });
  personId = person.body.id;
});

afterAll(async () => {
  await t.close();
});

describe('1. group-only admins cannot run a commit list; OAuth /mcp needs an active admin', () => {
  it('web commit refuses a user with only the admin group and is_admin=false', async () => {
    const groupOnly = await makeUser('group.only@example.org', { groupAdmin: true });
    await stageAndLock(groupOnly, UPDATE_USER(groupOnly, { is_admin: true }));
    const res = await webCommit(groupOnly);
    expect(res.status).toBe(403);
    const { rows } = await t.pool.query('SELECT is_admin FROM users WHERE id = $1', [groupOnly]);
    expect(rows[0].is_admin).toBe(false);
    await unlock(groupOnly);
  });

  it('web commit still runs for an active is_admin user', async () => {
    const flagAdmin = await makeUser('flag.commit@example.org', { isAdmin: true });
    await stageAndLock(flagAdmin, UPDATE_USER(personId, { display_name: 'Flag Committed' }));
    const res = await followRun(await webCommit(flagAdmin), flagAdmin);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Ran ');
    const { rows } = await t.pool.query('SELECT display_name FROM users WHERE id = $1', [personId]);
    expect(rows[0].display_name).toBe('Flag Committed');
    await unlock(flagAdmin);
  });

  it('web commit refuses a disabled is_admin user', async () => {
    const disabled = await makeUser('disabled.commit@example.org', {
      isAdmin: true,
      status: 'disabled',
    });
    await stageAndLock(disabled, UPDATE_USER(personId, { display_name: 'Should Not Apply' }));
    const res = await webCommit(disabled);
    expect(res.status).toBe(403);
    await unlock(disabled);
  });

  it('/mcp OAuth refuses a group-only admin token and accepts an active is_admin one', async () => {
    const groupOnly = await makeUser('group.mcp@example.org', { groupAdmin: true });
    const refused = await rpc('tools/list', {}, await mcpJwt(groupOnly));
    expect(refused.status).toBe(401);

    const flagAdmin = await makeUser('flag.mcp@example.org', { isAdmin: true });
    const accepted = await rpc('tools/list', {}, await mcpJwt(flagAdmin));
    expect(accepted.status).toBe(200);
  });
});

describe('2. web commit identity and restricted-mode lists', () => {
  it('audits a web commit with the committing admin as actor', async () => {
    await unlock(t.adminId);
    await stageAndLock(t.adminId, UPDATE_USER(personId, { title: 'Audited' }));
    const res = await followRun(await webCommit(t.adminId), t.adminId);
    expect(res.status).toBe(200);
    const { rows } = await t.pool.query(
      "SELECT actor_user_id FROM audit_events WHERE action = 'admin.updateUser' ORDER BY id DESC LIMIT 1",
    );
    expect(rows[0].actor_user_id).toBe(t.adminId);
    await unlock(t.adminId);
  });

  it('commits a createUser with a ref staged by a restricted-mode client', async () => {
    const extEmail = 'ext.web.commit@example.org';
    const subject = await createMcpIdentitySubject(t.pool, {
      ownerUserId: t.adminId,
      label: `Ext Web <${extEmail}>`,
    });
    const minted = await createMcpIdentityRefForSubject(t.pool, {
      ownerUserId: t.adminId,
      authKind: 'admin_token',
      authClientKey: tokenId,
      subjectId: subject.id,
    });
    const scope = adminScope();
    await setMcpIdentityMode(t.pool, scope, 'ref_only');
    await startSession();
    try {
      await unlock(t.adminId);
      const staged = await callTool('createUser', { body: { ref: `ref:${minted.handle}` } });
      expect(staged.isError, textOf(staged)).toBeFalsy();
    } finally {
      await setMcpIdentityMode(t.pool, scope, 'open');
    }
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: true });

    const res = await followRun(await webCommit(t.adminId), t.adminId);
    expect(res.status).toBe(200);
    const { rows } = await t.pool.query(
      `SELECT u.email, s.tunnus_user_id FROM mcp_identity_subjects s
         JOIN users u ON u.id = s.tunnus_user_id WHERE s.id = $1`,
      [subject.id],
    );
    expect(rows[0]).toMatchObject({ email: extEmail });
    const audited = await t.pool.query(
      "SELECT actor_user_id FROM audit_events WHERE action = 'admin.createUser' ORDER BY id DESC LIMIT 1",
    );
    expect(audited.rows[0].actor_user_id).toBe(t.adminId);
    await unlock(t.adminId);
  });

  it('commits a pseudo: reference staged in pseudo_ref mode', async () => {
    const scope = adminScope();
    await addMcpPseudonym(t.pool, {
      ownerUserId: t.adminId,
      subjectId: await personSubjectId(),
      pseudonym: 'Hardening Alias',
    });
    await setMcpIdentityMode(t.pool, scope, 'pseudo_ref');
    try {
      await unlock(t.adminId);
      const staged = await callTool('updateUser', {
        userId: 'pseudo:Hardening Alias',
        body: { display_name: 'Via Pseudonym' },
      });
      expect(staged.isError, textOf(staged)).toBeFalsy();
    } finally {
      await setMcpIdentityMode(t.pool, scope, 'open');
    }
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: true });
    const res = await followRun(await webCommit(t.adminId), t.adminId);
    expect(res.status).toBe(200);
    const { rows } = await t.pool.query('SELECT display_name FROM users WHERE id = $1', [personId]);
    expect(rows[0].display_name).toBe('Via Pseudonym');
    await unlock(t.adminId);
  });
});

/** @returns {Promise<string>} */
async function personSubjectId() {
  const { rows } = await t.pool.query(
    'SELECT id FROM mcp_identity_subjects WHERE owner_user_id = $1 AND tunnus_user_id = $2',
    [t.adminId, personId],
  );
  if (rows[0]) return rows[0].id;
  const created = await createMcpIdentitySubject(t.pool, {
    ownerUserId: t.adminId,
    userId: personId,
  });
  return created.id;
}

describe('3. opaque, encrypted cursors', () => {
  it('a next_cursor does not reveal the email or id of the row it points past', async () => {
    const page = await t.api('GET', '/users?limit=1');
    expect(page.status).toBe(200);
    expect(page.body.next_cursor).toEqual(expect.any(String));
    const raw = Buffer.from(page.body.next_cursor, 'base64url');
    const last = page.body.items[0];
    expect(raw.includes(Buffer.from(last.email))).toBe(false);
    expect(raw.includes(Buffer.from(last.id))).toBe(false);
    expect(() => JSON.parse(raw.toString('utf8'))).toThrow();
  });

  it('an encrypted cursor still pages forward', async () => {
    const first = await t.api('GET', '/users?limit=1');
    const second = await t.api(
      'GET',
      `/users?limit=1&cursor=${encodeURIComponent(first.body.next_cursor)}`,
    );
    expect(second.status).toBe(200);
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);
  });

  it('rejects a plain JSON cursor and a tampered cursor with the usual 400', async () => {
    const plain = Buffer.from(JSON.stringify({ email: 'a@example.org', id: personId })).toString(
      'base64url',
    );
    const forged = await t.api('GET', `/users?limit=1&cursor=${encodeURIComponent(plain)}`);
    expect(forged.status).toBe(400);
    expect(forged.body.error.code).toBe('invalid_request');

    const first = await t.api('GET', '/users?limit=1');
    const cursor = /** @type {string} */ (first.body.next_cursor);
    const flipped = (cursor[0] === 'A' ? 'B' : 'A') + cursor.slice(1);
    const tampered = await t.api('GET', `/users?limit=1&cursor=${encodeURIComponent(flipped)}`);
    expect(tampered.status).toBe(400);
    expect(tampered.body.error.code).toBe('invalid_request');
  });
});

describe('4. audit details: deleted users and non-ASCII addresses', () => {
  const GONE_USER = '11111111-2222-4333-8444-555555555555';
  const GONE_ADMIN = '66666666-7777-4888-8999-aaaaaaaaaaaa';

  beforeAll(async () => {
    await audit(t.pool, {
      actorUserId: t.adminId,
      action: 'test.hardening_gone_user',
      targetType: 'group',
      targetId: '1',
      details: {
        user_id: GONE_USER,
        granted_by: GONE_ADMIN,
        nested: { created_by: GONE_USER },
        note: `Zoë.O'Brien@example.org and ${PERSON_EMAIL}`,
      },
    });
    const scope = adminScope();
    await setMcpIdentityMode(t.pool, scope, 'ref_only');
  });
  afterAll(async () => {
    await setMcpIdentityMode(t.pool, adminScope(), 'open');
  });

  it('redacts identity keys even when the user row no longer exists, and non-ASCII addresses', async () => {
    const res = await t.api('GET', '/audit-events?limit=100');
    expect(res.status).toBe(200);
    const event = res.body.items.find(
      (/** @type {any} */ e) => e.action === 'test.hardening_gone_user',
    );
    expect(event).toBeTruthy();
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(GONE_USER);
    expect(text).not.toContain(GONE_ADMIN);
    expect(text).not.toContain('Zoë');
    expect(text).not.toContain("O'Brien");
    expect(text).not.toContain(PERSON_EMAIL);
    // Restricted answers keep only status and error of the details (docs/mcp-unlinkable-identities.md).
    expect(event.details).toEqual({});
    expect(event).not.toHaveProperty('actor_user_id');
    expect(event.by_self).toBe(true);
  });
});

describe('5. one representation per user in a response', () => {
  it('gives every entry for the same person the same ref in a restricted commit-list response', async () => {
    const scope = adminScope();
    await unlock(t.adminId);
    await setMcpIdentityMode(t.pool, scope, 'ref_only');
    await startSession();
    try {
      // Staged through the endpoint, so each entry keeps its session and form (`identity`).
      const subject = await ensureMcpIdentitySubjectForOwner(t.pool, {
        ownerUserId: t.adminId,
        userId: personId,
      });
      const minted = await createMcpIdentityRefForSubject(t.pool, {
        ownerUserId: t.adminId,
        authKind: 'admin_token',
        authClientKey: tokenId,
        subjectId: subject.id,
      });
      for (let i = 0; i < 25; i++) {
        const staged = await callTool('updateUser', {
          userId: `ref:${minted.handle}`,
          body: { title: `Parallel ${i}` },
        });
        expect(staged.isError, textOf(staged)).toBeFalsy();
      }
      const res = await callTool('getCommitList');
      const refs = new Set(
        /** @type {any} */ (res.structuredContent).commitList.map(
          (/** @type {any} */ item) => item.params.userId,
        ),
      );
      expect(refs.size).toBe(1);
      expect([...refs][0]).toBe(`ref:${minted.handle}`);
    } finally {
      await setMcpIdentityMode(t.pool, scope, 'open');
      await unlock(t.adminId);
    }
  });
});

describe('5b. one representation per user in an admin API response', () => {
  it('gives every audit row for the same person the same actor ref', async () => {
    const scope = adminScope();
    await setMcpIdentityMode(t.pool, scope, 'ref_only');
    try {
      for (let i = 0; i < 25; i++) {
        await audit(t.pool, {
          actorUserId: personId,
          action: `test.hardening_actor_${i}`,
          targetType: 'group',
          targetId: '1',
          details: {},
        });
      }
      const res = await t.api('GET', '/audit-events?limit=100');
      expect(res.status).toBe(200);
      const rows = res.body.items.filter((/** @type {any} */ e) =>
        e.action.startsWith('test.hardening_actor_'),
      );
      expect(rows.length).toBe(25);
      // No person is named in an audit answer: the actor is only shown as by_self.
      expect(
        rows.every((/** @type {any} */ e) => e.by_self === false && !('actor_user_id' in e)),
      ).toBe(true);
    } finally {
      await setMcpIdentityMode(t.pool, scope, 'open');
    }
  });
});

describe('6. getCommitList redacts staged identity fields in restricted mode', () => {
  it('hides email, display_name, title and phone_number, keeps the stored list', async () => {
    const scope = adminScope();
    await unlock(t.adminId);
    await stageDbMcpAction(t.pool, {
      userId: t.adminId,
      action: {
        operationId: 'createUser',
        command: 'users create',
        summary: 'Create a user',
        method: 'post',
        path: '/users',
        params: {},
        body: {
          email: 'staged.raw@example.org',
          display_name: 'Staged Raw Name',
          title: 'Staged Title',
          phone_number: '+358 40 000 0000',
          profile: { display_name: 'Nested Raw Name', email: 'nested.raw@example.org' },
        },
      },
    });
    await setMcpIdentityMode(t.pool, scope, 'ref_only');
    try {
      const res = await callTool('getCommitList');
      const text = textOf(res);
      expect(text).not.toContain('staged.raw@example.org');
      expect(text).not.toContain('nested.raw@example.org');
      expect(text).not.toContain('Staged Raw Name');
      expect(text).not.toContain('Nested Raw Name');
      expect(text).not.toContain('Staged Title');
      expect(text).not.toContain('+358 40 000 0000');
    } finally {
      await setMcpIdentityMode(t.pool, scope, 'open');
    }
    const state = await getDbMcpState(t.pool, t.adminId);
    const stored = /** @type {any} */ (state.commitList[state.commitList.length - 1]);
    expect(stored.body.email).toBe('staged.raw@example.org');
    expect(stored.body.display_name).toBe('Staged Raw Name');
    await unlock(t.adminId);
  });
});

describe('7. identity mode read fails closed', () => {
  it('returns 500 instead of falling back to open mode', async () => {
    await t.pool.query('ALTER TABLE mcp_client_settings RENAME TO mcp_client_settings_hold');
    try {
      const res = await t.api('GET', '/users?limit=1');
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('internal');
    } finally {
      await t.pool.query('ALTER TABLE mcp_client_settings_hold RENAME TO mcp_client_settings');
    }
  });
});
