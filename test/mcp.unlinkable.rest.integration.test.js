import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMcpPseudonym,
  createMcpIdentitySubject,
  ensureMcpIdentitySubjectForOwner,
  setMcpIdentityMode,
} from '../src/mcp/identity.js';
import { startAdmin } from './helpers/admin.js';

// Restricted MCP identity modes over the admin REST API (docs/mcp-unlinkable-identities.md).
// The harness runs with validateResponses on, so every restricted answer is checked against its
// x-tunnus-restricted-response schema as well.

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {string} */
let adminId;
/** @type {string} */
let tokenId;
/** @type {string} */
let openToken;
/** @type {Record<string, string>} */
const people = {};
const PHONE = '+358 40 123 4567';
const TITLE = 'Coordinator Title';

/**
 * @param {string} name
 * @param {Record<string, unknown>} [extra]
 */
async function makePerson(name, extra = {}) {
  const email = `${name.toLowerCase().replace(/\W+/g, '.')}@example.org`;
  const res = await t.api('POST', '/users', {
    body: { email, display_name: name, ...extra },
    token: openToken,
  });
  expect(res.status).toBe(201);
  people[name] = res.body.id;
  return res.body.id;
}

/**
 * Call the API as the restricted token, in one identity session.
 * @param {string} method
 * @param {string} path
 * @param {{ body?: unknown, session?: string, token?: string }} [opts]
 */
function restricted(method, path, { body, session = 'session-a', token } = {}) {
  return t.api(method, path, {
    body,
    token: token ?? t.token,
    headers: { 'tunnus-identity-session': session },
  });
}

/** The whole listing of people in one session, paged. */
async function listAll(session = 'session-a', limit = 2) {
  /** @type {any[]} */
  const items = [];
  let cursor;
  for (let guard = 0; guard < 100; guard++) {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (cursor) qs.set('cursor', cursor);
    const res = await restricted('GET', `/users?${qs}`, { session });
    expect(res.status).toBe(200);
    items.push(...res.body.items);
    cursor = res.body.next_cursor ?? undefined;
    if (!cursor) break;
  }
  return items;
}

beforeAll(async () => {
  t = await startAdmin({ schema: 'tunnus_mcp_unlinkable_rest_test' });
  adminId = t.adminId;
  const { rows } = await t.pool.query('SELECT id FROM admin_tokens WHERE user_id = $1', [adminId]);
  tokenId = rows[0].id;

  // An open-mode token for the same owner, made before the restricted mode is set.
  const created = await t.api('POST', '/admin-tokens', { body: { label: 'open' } });
  expect(created.status).toBe(201);
  openToken = created.body.token;

  await makePerson('Anna Alpha', { title: TITLE, phone_number: PHONE });
  await makePerson('Bertta Beta');
  await makePerson('Carl Gamma');
  await makePerson('Dora Delta');
  await makePerson('Eino Epsilon');
  await makePerson('Fanny Zeta');
  await makePerson('Gunnar Eta');
  await makePerson('Helmi Theta');

  // The label "Operator 1" points at Anna. The label is a role, so its owner-side subject is made here.
  const subject = await ensureMcpIdentitySubjectForOwner(t.pool, {
    ownerUserId: adminId,
    userId: people['Anna Alpha'],
  });
  await addMcpPseudonym(t.pool, {
    ownerUserId: adminId,
    subjectId: subject.id,
    pseudonym: 'Operator 1',
    spokenForms: ['operator one'],
  });

  await setMcpIdentityMode(
    t.pool,
    { ownerUserId: adminId, authKind: 'admin_token', authClientKey: tokenId },
    'pseudo_ref',
  );
});

afterAll(async () => {
  await t?.close?.();
});

describe('restricted answers: self, labels and references', () => {
  it('getMe gives self with groups and the mode, and no id, contact or dates', async () => {
    const res = await restricted('GET', '/me');
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: 'self', is_self: true, account_type: 'person' });
    expect(Object.keys(res.body.user).sort()).toEqual(
      ['account_type', 'groups', 'id', 'is_admin', 'is_self', 'status'].sort(),
    );
    expect(res.body).toHaveProperty('identity_mode', 'pseudo_ref');
    expect(res.body.token).toBeUndefined();
  });

  it('listPseudonyms gives the exact value, without the owner and without groups or dates', async () => {
    const res = await restricted('GET', '/pseudonyms');
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      { label: 'Operator 1', value: 'pseudo:Operator 1', spoken_forms: ['operator one'] },
    ]);
  });

  it('listPseudonyms is empty in ref_only mode', async () => {
    await setMcpIdentityMode(
      t.pool,
      { ownerUserId: adminId, authKind: 'admin_token', authClientKey: tokenId },
      'ref_only',
    );
    try {
      const res = await restricted('GET', '/pseudonyms');
      expect(res.body.items).toEqual([]);
    } finally {
      await setMcpIdentityMode(
        t.pool,
        { ownerUserId: adminId, authKind: 'admin_token', authClientKey: tokenId },
        'pseudo_ref',
      );
    }
  });

  it('getUser by label gives id, status and groups only, and writes a lookup audit row', async () => {
    const res = await restricted('GET', `/users/${encodeURIComponent('pseudo:Operator 1')}`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['groups', 'id', 'status']);
    expect(res.body.id).toBe('pseudo:Operator 1');
    const { rows } = await t.pool.query(
      `SELECT details FROM audit_events WHERE action = 'mcp.pseudonym_lookup' AND actor_user_id = $1`,
      [adminId],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].details).toMatchObject({ operation: 'getUser' });
  });

  it('getUser by self gives self with is_self and groups', async () => {
    const res = await restricted('GET', '/users/self');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'self', is_self: true });
    expect(res.body.groups).toBeDefined();
  });

  it('the plain id, an e-mail address and "self" in open mode are not accepted by a restricted token', async () => {
    const byId = await restricted('GET', `/users/${people['Bertta Beta']}`);
    expect(byId.status).toBe(400);
    const byEmail = await restricted('GET', '/users/bertta.beta@example.org');
    expect(byEmail.status).toBe(400);
  });

  it('listUsers shows references for everyone, the labelled person included, and no details', async () => {
    const items = await listAll('session-a');
    expect(items.length).toBe(
      Number(
        (await t.pool.query("SELECT count(*)::int AS n FROM users WHERE account_type = 'person'"))
          .rows[0].n,
      ),
    );
    for (const item of items) {
      expect(item.id).toMatch(/^(ref:|self$)/);
      expect(item).not.toHaveProperty('groups');
      expect(Object.keys(item).sort()).toEqual(
        expect.arrayContaining(['account_type', 'has_signed_in', 'id', 'is_admin', 'status']),
      );
      for (const key of [
        'created_at',
        'last_login_at',
        'last_email_verified_at',
        'totp_enabled',
        'passkey_count',
        'email',
        'display_name',
        'title',
        'phone_number',
      ]) {
        expect(item).not.toHaveProperty(key);
      }
    }
    expect(items.find((i) => i.id === 'self')?.is_self).toBe(true);
    expect(JSON.stringify(items)).not.toContain('Operator');
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
  });

  it('listUsers pages in a random order: every person once, and two listings differ', async () => {
    const first = await listAll('session-a', 2);
    const second = await listAll('session-a', 2);
    expect(new Set(first.map((i) => i.id)).size).toBe(first.length);
    expect(first.map((i) => i.id)).not.toEqual(second.map((i) => i.id));
  });

  it('listGroupMembers gives references too', async () => {
    const group = await t.api('POST', '/groups', { body: { name: 'testers' }, token: openToken });
    expect(group.status).toBe(201);
    for (const name of ['Anna Alpha', 'Bertta Beta']) {
      const granted = await t.api('PUT', `/groups/${group.body.id}/members/${people[name]}`, {
        token: openToken,
      });
      expect(granted.status).toBe(201);
    }
    const res = await restricted('GET', `/groups/${group.body.id}/members?limit=50`);
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBe(2);
    for (const item of res.body.items) {
      expect(item.user_id).toMatch(/^(ref:|self$)/);
      expect(Object.keys(item).sort()).toEqual(
        expect.arrayContaining(['group_id', 'group_name', 'user_id']),
      );
    }
  });
});

describe('sessions', () => {
  it('a reference of one session is refused in another, and so is its cursor', async () => {
    const a = (await listAll('session-a', 50)).find((i) => i.id.startsWith('ref:'));
    const ref = a ? a.id : null;
    expect(ref).not.toBeNull();
    const other = await restricted('GET', `/users/${encodeURIComponent(ref)}`, {
      session: 'session-b',
    });
    expect(other.status).toBe(400);

    const page1 = await restricted('GET', '/users?limit=2', { session: 'session-a' });
    expect(page1.body.next_cursor).toBeTruthy();
    const crossed = await restricted(
      'GET',
      `/users?limit=2&cursor=${encodeURIComponent(page1.body.next_cursor)}`,
      {
        session: 'session-b',
      },
    );
    expect(crossed.status).toBe(400);
  });

  it('the same person has different references in two sessions, and one in each', async () => {
    const listingA = await listAll('session-a', 50);
    const listingB = await listAll('session-b', 50);
    const refsA = new Set(listingA.map((i) => i.id));
    for (const item of listingB) {
      if (item.id !== 'self') expect(refsA.has(item.id)).toBe(false);
    }
  });

  it('a reference from listUsers works for getUser in its own session', async () => {
    const items = await listAll('session-c', 50);
    const ref = items.find((i) => i.id.startsWith('ref:'))?.id;
    const res = await restricted('GET', `/users/${encodeURIComponent(ref)}`, {
      session: 'session-c',
    });
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(ref);
    expect(res.body.groups).toBeDefined();
  });

  it('refuses a request whose session header is longer than 200 characters', async () => {
    const res = await restricted('GET', '/me', { session: 'x'.repeat(201) });
    expect(res.status).toBe(400);
  });
});

describe('refused operations and parameters', () => {
  it('operations the restricted modes do not offer answer 403', async () => {
    expect((await restricted('GET', '/admin-tokens')).status).toBe(403);
    expect((await restricted('POST', `/users/${people['Bertta Beta']}/totp`)).status).toBe(403);
  });

  it('hidden and sensitive parameters answer 400', async () => {
    for (const path of [
      '/users?owner=self',
      '/users?account_type=person',
      '/users?activates_after=2020-01-01T00:00:00Z',
      '/users?disables_before=2030-01-01T00:00:00Z',
      '/users?email=anna.alpha@example.org',
      '/users?q=anna',
      '/users?name=anna',
      '/audit-events?actor_user_id=' + adminId,
      '/audit-events?target_id=x',
    ]) {
      const res = await restricted('GET', path);
      expect(res.status, path).toBe(400);
    }
  });
});

describe('audit and secrets', () => {
  it('audit answers carry only the stable fields, the owner flag, and status and error', async () => {
    await restricted('GET', '/users/self');
    const res = await restricted('GET', '/audit-events?limit=50');
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    for (const event of res.body.items) {
      expect(Object.keys(event).sort()).toEqual(
        expect.arrayContaining(['action', 'at', 'details', 'id', 'target_type', 'by_self']),
      );
      for (const key of Object.keys(event)) {
        expect(['action', 'at', 'by_self', 'details', 'id', 'target_id', 'target_type']).toContain(
          key,
        );
      }
      for (const key of Object.keys(event.details)) expect(['status', 'error']).toContain(key);
      if (event.target_type === 'user') expect(event).not.toHaveProperty('target_id');
    }
  });

  it('no restricted answer contains a name, e-mail, phone number, title, or a raw user id', async () => {
    const paths = [
      '/me',
      '/pseudonyms',
      '/users?limit=50',
      '/users/' + encodeURIComponent('pseudo:Operator 1'),
      '/users/self',
      '/groups',
      '/audit-events?limit=50',
      '/users/' + encodeURIComponent('pseudo:Operator 1') + '/groups',
    ];
    const secrets = [
      ...Object.keys(people),
      ...Object.keys(people).map((n) => n.split(' ')[0]),
      ...Object.values(people),
      adminId,
      'example.org',
      PHONE.replace(/\s/g, ''),
      TITLE,
    ];
    for (const path of paths) {
      const res = await restricted('GET', path);
      const text = JSON.stringify(res.body);
      for (const secret of secrets) {
        expect(text.includes(secret), `${path} contains ${secret}`).toBe(false);
      }
    }
  });
});

describe('creating and deleting through a label', () => {
  it('createUser from an unlinked label answers with that label', async () => {
    const subject = await createMcpIdentitySubject(t.pool, {
      ownerUserId: adminId,
      label: 'Hilkka Iota <hilkka.iota@example.org>',
    });
    await addMcpPseudonym(t.pool, {
      ownerUserId: adminId,
      subjectId: subject.id,
      pseudonym: 'Operator 2',
    });
    const res = await restricted('POST', '/users', { body: { ref: 'pseudo:Operator 2' } });
    expect(res.status).toBe(201);
    expect(res.body.id).toBe('pseudo:Operator 2');
    expect(res.body).not.toHaveProperty('email');
    const { rows } = await t.pool.query('SELECT email FROM users WHERE email = $1', [
      'hilkka.iota@example.org',
    ]);
    expect(rows.length).toBe(1);
  });

  it('deleting the person frees the label and removes its notes', async () => {
    const id = await makePerson('Ilari Kappa');
    const subject = await ensureMcpIdentitySubjectForOwner(t.pool, {
      ownerUserId: adminId,
      userId: id,
    });
    await t.pool.query("UPDATE mcp_identity_subjects SET notes = 'private note' WHERE id = $1", [
      subject.id,
    ]);
    const label = await addMcpPseudonym(t.pool, {
      ownerUserId: adminId,
      subjectId: subject.id,
      pseudonym: 'Operator 3',
    });
    expect(label.pseudonym).toBe('Operator 3');
    const removed = await t.api('DELETE', `/users/${id}`, { token: openToken });
    expect(removed.status).toBe(204);
    const { rows } = await t.pool.query(
      'SELECT count(*)::int AS n FROM mcp_pseudonyms WHERE owner_user_id = $1 AND pseudonym = $2',
      [adminId, 'Operator 3'],
    );
    expect(rows[0].n).toBe(0);
    const { rows: notes } = await t.pool.query(
      'SELECT count(*)::int AS n FROM mcp_identity_subjects WHERE id = $1',
      [subject.id],
    );
    expect(notes[0].n).toBe(0);
  });
});

describe('open mode is unchanged', () => {
  it('an open token still sees ids, e-mail addresses and self is refused', async () => {
    const res = await t.api('GET', `/users/${people['Anna Alpha']}`, { token: openToken });
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(people['Anna Alpha']);
    expect(res.body.email).toBe('anna.alpha@example.org');
    const self = await t.api('GET', '/users/self', { token: openToken });
    expect(self.status).toBe(400);
  });
});
