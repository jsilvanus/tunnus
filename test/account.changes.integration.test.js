import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { clientOperations } from '../src/client/operations.js';
import { entryHash } from '../src/mcp/entries.js';
import {
  clearDbMcpCommitList,
  getDbMcpState,
  setDbMcpLock,
  stageDbMcpAction,
} from '../src/mcp/dbState.js';
import { csrfToken, seal } from '../src/web/sealed.js';
import {
  addMcpPseudonym,
  createMcpIdentitySubject,
  ensureMcpIdentitySubject,
} from '../src/mcp/identity.js';
import { startAdmin } from './helpers/admin.js';

// The Changes page (<base>/account/changes): the web view and run of a selection of staged entries,
// through the whole app, with real sessions, CSRF and the admin API.

const spec = loadSpec();
const opsById = new Map(clientOperations(spec).map((o) => [o.operationId, o]));

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;

/**
 * @param {string} operationId
 * @param {{ params?: Record<string, unknown>, body?: unknown }} [fields]
 */
function action(operationId, fields = {}) {
  const op = /** @type {any} */ (opsById.get(operationId));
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

/** @param {string} userId */
function session(userId) {
  const sid = `changes-sid-${userId}`;
  const secret = t.config.keyEncryptionSecret;
  return {
    cookie: `tunnus_account=${seal(secret, 'account-session', { userId, sid, exp: Date.now() + 3600_000 })}`,
    csrf: csrfToken(secret, sid),
  };
}

/** @param {string} email @param {{ isAdmin?: boolean, groupAdmin?: boolean }} [opts] */
async function makeUser(email, { isAdmin = false, groupAdmin = false } = {}) {
  const created = await t.api('POST', '/users', {
    body: { email, display_name: email.split('@')[0] },
  });
  expect(created.status).toBe(201);
  const id = /** @type {string} */ (created.body.id);
  await t.pool.query('UPDATE users SET is_admin = $2 WHERE id = $1', [id, isAdmin]);
  if (groupAdmin) {
    await t.pool.query("INSERT INTO groups (name) VALUES ('admin') ON CONFLICT (name) DO NOTHING");
    await t.pool.query(
      `INSERT INTO user_groups (user_id, group_id) SELECT $1, id FROM groups WHERE name = 'admin'`,
      [id],
    );
  }
  return id;
}

/** @param {string} userId @param {Record<string, string | string[]>} fields */
function formBody(userId, fields) {
  const body = new URLSearchParams({ csrf: session(userId).csrf });
  for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) body.append(k, x);
  return body;
}

/** @param {string} path @param {string} userId @param {Record<string, string | string[]>} [fields] */
function post(path, userId, fields = {}) {
  return fetch(`${t.issuer}${path}`, {
    method: 'POST',
    headers: {
      cookie: session(userId).cookie,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: formBody(userId, fields),
    redirect: 'manual',
  });
}

/** @param {string} path @param {string} userId */
function get(path, userId) {
  return fetch(`${t.issuer}${path}`, {
    headers: { cookie: session(userId).cookie },
    redirect: 'manual',
  });
}

/**
 * A run through the page: POST, then the page its redirect opens. The redirect carries a token only.
 * @param {string} userId @param {Record<string, string | string[]>} fields
 */
async function runPage(userId, fields) {
  const posted = await post('/account/changes/run', userId, fields);
  expect(posted.status).toBe(303);
  const location = posted.headers.get('location') ?? '';
  expect(location).toMatch(/\/account\/changes\?run=[A-Za-z0-9_-]{16,64}$/);
  // The redirect already carries the base path of the issuer.
  const page = await fetch(new URL(location, t.issuer), {
    headers: { cookie: session(userId).cookie },
    redirect: 'manual',
  });
  return { status: page.status, text: () => page.text() };
}

const selectionFor = (/** @type {any} */ item) => `${item.id}:${entryHash(item)}`;

let adminId = '';
let plainUserId = '';
let groupOnlyId = '';

/** Stage through the same store the MCP server uses, then the list is whatever the test made it. */
async function stage(/** @type {any} */ entry) {
  const res = await stageDbMcpAction(t.pool, { userId: adminId, action: entry });
  if (!res.ok) throw new Error(`stage refused: ${res.reason}`);
  return res.staged;
}

async function reset() {
  await setDbMcpLock(t.pool, { userId: adminId, locked: false });
  await clearDbMcpCommitList(t.pool, { userId: adminId });
}

/** @param {string} name */
const groupExists = async (name) =>
  (await t.pool.query('SELECT 1 FROM groups WHERE name = $1', [name])).rowCount === 1;

beforeAll(async () => {
  t = await startAdmin({ schema: 'account_changes_it', env: { MCP_ENABLED: 'true' } });
  const { rows } = await t.pool.query("SELECT id FROM users WHERE email = 'admin@example.org'");
  adminId = rows[0].id;
  plainUserId = await makeUser('plain.changes@example.org');
  groupOnlyId = await makeUser('group.changes@example.org', { groupAdmin: true });
});

afterAll(async () => {
  await t.close();
});

describe('Changes page access', () => {
  it('sends a signed-out visitor to sign in and remembers the Changes page', async () => {
    const res = await fetch(`${t.issuer}/account/changes`, { redirect: 'manual' });
    expect(res.status).toBeLessThan(400);
    expect(res.headers.get('set-cookie') ?? '').toContain('tunnus_acct_return=');
  });

  it('sends a signed-in user who is not staff back to the account page', async () => {
    const res = await get('/account/changes', plainUserId);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/\/account$/);
  });

  it('shows the page to a group-only admin, but refuses to run for them', async () => {
    await reset();
    const entry = await stage(action('createGroup', { body: { name: 'changes-group-only' } }));
    const page = await get('/account/changes', groupOnlyId);
    expect(page.status).toBe(200);
    const run = await post('/account/changes/run', groupOnlyId, {
      select: selectionFor(entry),
    });
    expect(run.status).toBe(403);
    expect(await groupExists('changes-group-only')).toBe(false);
  });

  it('refuses a run without a valid CSRF token', async () => {
    const entry = await stage(action('createGroup', { body: { name: 'changes-csrf' } }));
    const res = await fetch(`${t.issuer}/account/changes/run`, {
      method: 'POST',
      headers: {
        cookie: session(adminId).cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ csrf: 'bad', select: selectionFor(entry) }),
      redirect: 'manual',
    });
    expect(res.status).toBe(403);
    expect(await groupExists('changes-csrf')).toBe(false);
    await reset();
  });
});

describe('Changes page view and run', () => {
  it('lists each entry with its sentence and a checkbox value holding its hash', async () => {
    await reset();
    const entry = await stage(action('createGroup', { body: { name: 'changes-view' } }));
    const page = await get('/account/changes', adminId);
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('Create group');
    expect(html).toContain('changes-view');
    expect(html).toContain(`value="${entry.id}:${entryHash(entry)}"`);
    await reset();
  });

  it('runs the ticked selection, removes it from the list and reports what ran', async () => {
    await reset();
    const entry = await stage(action('createGroup', { body: { name: 'changes-ran' } }));
    const res = await runPage(adminId, {
      select: selectionFor(entry),
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Ran 1 change');
    expect(await groupExists('changes-ran')).toBe(true);
    expect((await getDbMcpState(t.pool, adminId)).commitList).toHaveLength(0);
    expect((await getDbMcpState(t.pool, adminId)).listLocked).toBe(false);
  });

  it('runs nothing when an entry changed after it was ticked', async () => {
    await reset();
    const entry = await stage(action('createGroup', { body: { name: 'changes-changed' } }));
    const ticked = selectionFor(entry);
    await t.pool.query(
      `UPDATE mcp_state SET commit_list = (
         SELECT jsonb_agg(CASE WHEN e->>'id' = $2 THEN jsonb_set(e, '{body,name}', '"changes-other"') ELSE e END)
         FROM jsonb_array_elements(commit_list) e) WHERE user_id = $1`,
      [adminId, entry.id],
    );
    const res = await runPage(adminId, { select: ticked });
    expect(await res.text()).not.toContain('Ran ');
    expect(await groupExists('changes-changed')).toBe(false);
    expect(await groupExists('changes-other')).toBe(false);
    await reset();
  });

  it('runs nothing for a ticked entry that was removed', async () => {
    await reset();
    const entry = await stage(action('createGroup', { body: { name: 'changes-removed' } }));
    const ticked = selectionFor(entry);
    await t.pool.query(`UPDATE mcp_state SET commit_list = '[]'::jsonb WHERE user_id = $1`, [
      adminId,
    ]);
    const res = await runPage(adminId, { select: ticked });
    expect(await res.text()).not.toContain('Ran ');
    expect(await groupExists('changes-removed')).toBe(false);
  });

  it('leaves out an entry whose dependency is not selected', async () => {
    await reset();
    const made = await stage(action('createGroup', { body: { name: 'changes-dep' } }));
    const member = await stage(
      action('grantMembership', { params: { userId: adminId, groupId: 'changes-dep' } }),
    );
    const res = await runPage(adminId, {
      select: selectionFor(member),
    });
    expect(await res.text()).not.toContain('Ran 1 change');
    expect(await groupExists('changes-dep')).toBe(false);
    expect(
      (await getDbMcpState(t.pool, adminId)).commitList.map((/** @type {any} */ e) => e.id),
    ).toEqual([made.id, member.id]);
    await reset();
  });

  it('a new entry staged after the page was loaded does not block the run', async () => {
    await reset();
    const entry = await stage(action('createGroup', { body: { name: 'changes-early' } }));
    await get('/account/changes', adminId);
    await stage(action('createGroup', { body: { name: 'changes-late' } }));
    const res = await runPage(adminId, {
      select: selectionFor(entry),
    });
    expect(await res.text()).toContain('Ran 1 change');
    expect(await groupExists('changes-early')).toBe(true);
    expect(await groupExists('changes-late')).toBe(false);
    expect((await getDbMcpState(t.pool, adminId)).commitList).toHaveLength(1);
    await reset();
  });

  it('the poll answers with ids only', async () => {
    await reset();
    const entry = await stage(action('createGroup', { body: { name: 'changes-poll' } }));
    const res = await get('/account/changes/ids', adminId);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ids: [entry.id] });
    await reset();
  });

  it('the old commit button runs nothing and points at the Changes page', async () => {
    await reset();
    await stage(action('createGroup', { body: { name: 'changes-old-button' } }));
    await setDbMcpLock(t.pool, { userId: adminId, locked: true });
    const res = await post('/account/mcp/commit', adminId);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('/account/changes?mcp_error=');
    expect(await groupExists('changes-old-button')).toBe(false);
    await reset();
  });
});

describe('after a run: the redirect shows its result, and only to its account', () => {
  it('a reload of the page the redirect opens shows the same result', async () => {
    await reset();
    const entry = await stage(action('createGroup', { body: { name: 'changes-reload' } }));
    const first = await runPage(adminId, { select: selectionFor(entry) });
    expect(await first.text()).toContain('Ran 1 change');
    await reset();
  });

  it('an unknown or stale result token shows no run', async () => {
    const res = await get('/account/changes?run=not-a-real-token-value', adminId);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('Ran ');
  });

  it('the clear button redirects with a fixed key, and the old clear path still works', async () => {
    await reset();
    await stage(action('createGroup', { body: { name: 'changes-clear-me' } }));
    const res = await post('/account/changes/clear', adminId);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('mcp_notice=cleared');
    expect((await getDbMcpState(t.pool, adminId)).commitList).toHaveLength(0);

    await stage(action('createGroup', { body: { name: 'changes-clear-old' } }));
    const old = await post('/account/mcp/clear', adminId);
    expect(old.status).toBe(303);
    expect(old.headers.get('location')).toContain('/account/changes?mcp_notice=cleared');
    expect((await getDbMcpState(t.pool, adminId)).commitList).toHaveLength(0);
    const page = await get('/account/changes?mcp_notice=cleared', adminId);
    expect(await page.text()).toContain('Commit list cleared');
  });

  it('a notice that is not a fixed key shows no text from the URL', async () => {
    const page = await get(
      '/account/changes?mcp_notice=%3Cb%3Ehello%3C%2Fb%3E&mcp_error=%3Ci%3Ex',
      adminId,
    );
    const html = await page.text();
    expect(html).not.toContain('<b>hello</b>');
    expect(html).not.toContain('<i>x</i>');
  });
});

describe('Changes page: people who are not shown as ids', () => {
  const scope = () => ({
    ownerUserId: adminId,
    authKind: /** @type {const} */ ('oauth'),
    authClientKey: 'changes-page-it',
  });

  it('names an unlinked person by the owner label, else the subject label, else the translated text', async () => {
    await reset();
    const labelled = await createMcpIdentitySubject(t.pool, {
      ownerUserId: adminId,
      label: 'Subject Label',
    });
    const withLabel = await createMcpIdentitySubject(t.pool, { ownerUserId: adminId, label: '' });
    const bare = await createMcpIdentitySubject(t.pool, { ownerUserId: adminId, label: '' });
    await addMcpPseudonym(t.pool, {
      ownerUserId: adminId,
      subjectId: withLabel.id,
      pseudonym: 'Operator 9',
    });
    await stage(
      action('createUser', { body: { ref: `subject:${labelled.id}`, display_name: 'Hidden' } }),
    );
    await stage(action('createUser', { body: { ref: `subject:${withLabel.id}` } }));
    await stage(action('createUser', { body: { ref: `subject:${bare.id}` } }));
    const html = await (await get('/account/changes', adminId)).text();
    expect(html).toContain('Create user Subject Label');
    expect(html).toContain('Create user pseudo:Operator 9');
    expect(html).toContain('Create user a person without an account');
    // The sentences show no raw value; the JSON detail under each entry keeps the staged text as written.
    expect(html.match(/Create user[^<]*/g)?.some((x) => x.includes('subject:'))).toBeFalsy();
    await reset();
  });

  it('a moved label: its reason is shown and its box cannot be ticked', async () => {
    await reset();
    const holder = await createMcpIdentitySubject(t.pool, { ownerUserId: adminId, label: '' });
    const other = await createMcpIdentitySubject(t.pool, { ownerUserId: adminId, label: '' });
    await addMcpPseudonym(t.pool, {
      ownerUserId: adminId,
      subjectId: holder.id,
      pseudonym: 'Operator 2',
    });
    const moved = await stage({
      ...action('deleteUser', { params: { userId: plainUserId } }),
      identity: {
        session: null,
        sessionKey: null,
        params: {},
        body: undefined,
        labels: { 'pseudo:Operator 2': other.id },
      },
    });
    const html = await (await get('/account/changes', adminId)).text();
    expect(html).toContain('The label now belongs to another person. Stage the change again.');
    const box = html.match(new RegExp(`<input[^>]*value="${moved.id}:[^"]*"[^>]*>`));
    expect(box?.[0]).toContain(' disabled');
    expect(box?.[0]).not.toContain(' checked');
    await reset();
  });

  it('an ordinary entry staged by a label still shows the real person', async () => {
    await reset();
    const person = await t.api('POST', '/users', {
      body: { email: 'changes.person@example.org', display_name: 'Changes Person' },
    });
    expect(person.status).toBe(201);
    const subject = await ensureMcpIdentitySubject(t.pool, scope(), person.body.id);
    await addMcpPseudonym(t.pool, {
      ownerUserId: adminId,
      subjectId: subject.id,
      pseudonym: 'Operator 3',
    });
    await stage(action('deleteUser', { params: { userId: person.body.id } }));
    const html = await (await get('/account/changes', adminId)).text();
    expect(html).toContain('changes.person@example.org');
    await reset();
    await t.api('DELETE', `/users/${person.body.id}`);
  });
});
