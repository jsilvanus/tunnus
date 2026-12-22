import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanPurpose } from '../src/inviteRules.js';
import {
  createInvitation,
  getInvitation,
  InviteError,
  listGiveableGroups,
  listInvitations,
  mayGiveAll,
  mayInvite,
  revokeInvitation,
  tokenHash,
} from '../src/invitations.js';
import { deleteEndedInvitations } from '../src/jobs/cleanup.js';
import * as passkeys from '../src/passkeys.js';
import { createAuthenticator } from './helpers/authenticator.js';
import { startAdmin } from './helpers/admin.js';
import { browser, startTunnus } from './helpers/harness.js';

/**
 * Invitations, phase 2 (docs/invitations-plan.md): the group rules and their refusals, the limits,
 * revoking, the leader's list, the pages (form, result, reload, freshness, escaping), the admin API,
 * the feature switched off, and cleanup. The tokens are checked against the database and the audit
 * rows.
 */

const FORM = 'application/x-www-form-urlencoded';

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let off;

beforeAll(async () => {
  t = await startAdmin({
    schema: 'tunnus_invites_it',
    hostname: 'localhost',
    env: {
      PASSKEYS_ENABLED: 'true',
      PASSKEY_RP_ID: 'localhost',
      INVITES_ENABLED: 'true',
      INVITE_GROUPS: 'leaders',
    },
  });
  off = await startTunnus({
    schema: 'tunnus_invites_off_it',
    hostname: 'localhost',
    env: { PASSKEYS_ENABLED: 'true', PASSKEY_RP_ID: 'localhost' },
  });
  await groups();
});

afterAll(async () => {
  await t?.close();
  await off?.close();
});

/** @type {Record<string, number>} */
const gid = {};

/**
 * The groups every test uses. Some are invitable, some are not, and some imply others.
 */
async function groups() {
  /**
   * @param {string} name
   * @param {boolean} invitable
   * @param {string} [description]
   */
  const make = async (name, invitable, description = name) => {
    const { rows } = await t.pool.query(
      'INSERT INTO groups (name, description, invitable) VALUES ($1, $2, $3) RETURNING id',
      [name, description, invitable],
    );
    gid[name] = Number(rows[0].id);
  };
  await make('leaders', false);
  await make('rota', true);
  await make('events', true);
  await make('rota-plus', true);
  await make('quiet', false);
  await make('deputies', false);
  await make('helpers', true);
  await make('mid', false);
  await make('two-steps', true);
  await make('direct-admin', true);
  await make('office/admin', false);
  await make('owner', true);
  await make('other', true);
  await make('<i>lounge</i>', true);
  await imply('rota-plus', 'rota');
  await imply('deputies', 'leaders');
  await imply('helpers', 'leaders');
  await imply('two-steps', 'mid');
  await imply('mid', 'office/admin');
  await imply('direct-admin', 'office/admin');
}

/** @param {string} source @param {string} implied */
async function imply(source, implied) {
  await t.pool.query(
    'INSERT INTO group_implications (source_group_id, implied_group_id) VALUES ($1, $2)',
    [gid[source], gid[implied]],
  );
}

let seq = 0;

/**
 * A person with an address and the named groups. The address is confirmed now, so a passkey
 * sign-in does not ask for an emailed code.
 * @param {string[]} names
 */
async function person(names = []) {
  const email = `leader-${++seq}@example.org`;
  const { rows } = await t.pool.query(
    'INSERT INTO users (email, display_name, last_email_verified_at) VALUES ($1, $2, now()) RETURNING id',
    [email, `Leader ${seq}`],
  );
  const id = /** @type {string} */ (rows[0].id);
  for (const name of names) {
    await t.pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)', [
      id,
      gid[name],
    ]);
  }
  return { id, email, displayName: `Leader ${seq}` };
}

/** A new software authenticator for the test origin. */
const newAuth = () => createAuthenticator({ rpId: 'localhost', origin: t.origin });

/**
 * Add a passkey for `user` through the core functions, so the person can sign in to /account.
 * @param {{ id: string, email: string | null, displayName: string }} user
 */
async function enroll(user) {
  const auth = newAuth();
  const binding = `reg-${randomUUID()}`;
  const who = {
    id: user.id,
    email: /** @type {string} */ (user.email),
    displayName: user.displayName,
  };
  const opts = await passkeys.registrationOptions(t.pool, t.config, { binding, user: who });
  if (!opts.ok) throw new Error(`registration refused: ${opts.reason}`);
  const result = await passkeys.verifyRegistration(t.pool, t.config, {
    binding,
    user: who,
    response: auth.register(opts.options),
    name: 'My phone',
  });
  if (!result.ok) throw new Error(`registration failed: ${result.reason}`);
  return auth;
}

/**
 * Sign a browser in to /account with a passkey. The browser is then fresh for an invitation.
 * @param {ReturnType<typeof newAuth>} auth
 */
async function signIn(auth) {
  const b = browser('en');
  const options = JSON.parse(
    (await b.go(`${t.issuer}/account/login/passkey/options`, { method: 'POST' })).body,
  );
  const done = await b.go(`${t.issuer}/account/login/passkey`, {
    method: 'POST',
    headers: { 'content-type': FORM },
    body: new URLSearchParams({ response: JSON.stringify(auth.get(options)) }),
  });
  expect(done.finalUrl).toBe(`${t.issuer}/account`);
  return b;
}

/**
 * A leader signed in with a passkey.
 * @param {string[]} names
 */
async function leader(
  names = [
    'leaders',
    'rota',
    'events',
    'rota-plus',
    'quiet',
    'helpers',
    'two-steps',
    'direct-admin',
    'owner',
    'office/admin',
    '<i>lounge</i>',
  ],
) {
  const who = await person(names);
  const auth = await enroll(who);
  return { ...who, auth, b: await signIn(auth) };
}

/** The deps the functions take. */
const deps = () => ({ pool: t.pool, config: t.config });

/**
 * @param {string} sql
 * @param {unknown[]} [params]
 */
const rowsOf = async (sql, params = []) => (await t.pool.query(sql, params)).rows;

/** A form POST from a browser. */
/**
 * @param {ReturnType<typeof browser>} b
 * @param {string} path
 * @param {Record<string, string>} data
 */
const post = (b, path, data) =>
  b.go(`${t.issuer}${path}`, {
    method: 'POST',
    headers: { 'content-type': FORM },
    body: new URLSearchParams(data),
  });

/**
 * The CSRF token and the form id of the invitations page, as the browser has them.
 * @param {ReturnType<typeof browser>} b
 */
async function formOf(b) {
  const { body } = await b.go(`${t.issuer}/account/invitations`);
  const csrf = /name="csrf" value="([^"]+)"/.exec(body)?.[1];
  const form = /name="form" value="([^"]+)"/.exec(body)?.[1];
  if (!csrf || !form) throw new Error('no invitation form on the page');
  return { csrf, form };
}

/**
 * Inserts an invitation row directly, for states the functions do not make on their own.
 * @param {{ inviter: string, group?: string, uses?: number, maxUses?: number, expires?: string, revoked?: string | null, created?: string }} o
 */
async function insertInvitation(o) {
  const { rows } = await t.pool.query(
    `INSERT INTO invitations (token_hash, purpose, inviter_id, max_uses, use_count, expires_at, revoked_at, created_at)
     VALUES ($1, 'Test', $2, $3, $4, now() + $5::interval,
             CASE WHEN $6::text IS NULL THEN NULL ELSE now() + $6::interval END,
             now() + $7::interval)
     RETURNING id`,
    [
      `h-${randomUUID()}`,
      o.inviter,
      o.maxUses ?? 1,
      o.uses ?? 0,
      o.expires ?? '7 days',
      o.revoked ?? null,
      '0 days',
    ],
  );
  const id = String(rows[0].id);
  await t.pool.query('INSERT INTO invitation_groups (invitation_id, group_id) VALUES ($1, $2)', [
    id,
    gid[o.group ?? 'rota'],
  ]);
  return id;
}

const GOOD = (over = {}) => ({
  purpose: 'Rota for the autumn',
  groupIds: [gid.rota],
  maxUses: 1,
  days: 7,
  ...over,
});

/**
 * Asserts that a promise rejects with an InviteError of this status and code.
 * @param {Promise<unknown>} promise
 * @param {number} status
 * @param {string} code
 */
async function refuses(promise, status, code) {
  const err = await promise.then(
    () => null,
    (e) => e,
  );
  expect(err, `expected ${code}`).toBeInstanceOf(InviteError);
  expect(err.status).toBe(status);
  expect(err.code).toBe(code);
}

describe('who may invite', () => {
  it('lets a member of INVITE_GROUPS invite, counting groups by implication', async () => {
    const direct = await person(['leaders']);
    const implied = await person(['deputies']);
    expect(await mayInvite(t.pool, direct.id, t.config)).toBe(true);
    expect(await mayInvite(t.pool, implied.id, t.config)).toBe(true);
  });

  it('does not let an administrator in who is not in INVITE_GROUPS', async () => {
    const admin = await person(['office/admin']);
    await t.pool.query('UPDATE users SET is_admin = true WHERE id = $1', [admin.id]);
    expect(await mayInvite(t.pool, admin.id, t.config)).toBe(false);
  });

  it('refuses a person who is not a member, and a disabled account', async () => {
    const plain = await person(['rota']);
    expect(await mayInvite(t.pool, plain.id, t.config)).toBe(false);
    const disabled = await person(['leaders']);
    await t.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [disabled.id]);
    expect(await mayInvite(t.pool, disabled.id, t.config)).toBe(false);
  });

  it('is off while the feature is off', async () => {
    const leaderOff = await person(['leaders']);
    const featureOff = { ...t.config, invites: { ...t.config.invites, enabled: false } };
    expect(await mayInvite(t.pool, leaderOff.id, featureOff)).toBe(false);
  });
});

describe('which groups a leader may give', () => {
  it('gives only held, invitable groups whose closure is safe', async () => {
    const who = await person([
      'leaders',
      'rota',
      'events',
      'rota-plus',
      'quiet',
      'helpers',
      'two-steps',
      'direct-admin',
      'owner',
      'office/admin',
    ]);
    const names = (await listGiveableGroups(t.pool, who.id, t.config)).map((g) => g.name);
    // Not invitable: leaders, quiet, office/admin. Invite group or implying one: helpers.
    // Two steps to a privileged name: two-steps. Direct privileged implication: direct-admin
    // (not held here). Privileged name: owner. Held and safe: rota, events, rota-plus.
    expect(names).toEqual(['events', 'rota', 'rota-plus']);
  });

  it('refuses a group the leader does not hold, even when invitable', async () => {
    const who = await person(['leaders']);
    expect(await mayGiveAll(t.pool, who.id, [gid.other], t.config)).toBe(false);
    expect(await mayGiveAll(t.pool, who.id, [gid.rota], t.config)).toBe(false);
  });

  it('refuses a group that implies an admin group directly, and through two steps', async () => {
    const who = await person(['leaders', 'direct-admin', 'two-steps', 'mid']);
    const names = (await listGiveableGroups(t.pool, who.id, t.config)).map((g) => g.name);
    expect(names).not.toContain('direct-admin');
    expect(names).not.toContain('two-steps');
  });

  it('refuses a group that implies an INVITE_GROUPS group', async () => {
    const who = await person(['leaders', 'helpers']);
    expect(await mayGiveAll(t.pool, who.id, [gid.helpers], t.config)).toBe(false);
  });

  it('refuses an empty list, and any id that is not giveable', async () => {
    const who = await person(['leaders', 'rota', 'events']);
    expect(await mayGiveAll(t.pool, who.id, [], t.config)).toBe(false);
    expect(await mayGiveAll(t.pool, who.id, [gid.rota, gid.events], t.config)).toBe(true);
    expect(await mayGiveAll(t.pool, who.id, [gid.rota, gid.quiet], t.config)).toBe(false);
  });
});

describe('making an invitation', () => {
  it('makes one, with the groups, and returns the token once', async () => {
    const who = await person(['leaders', 'rota']);
    const made = await createInvitation(deps(), who.id, GOOD({ groupIds: [String(gid.rota)] }));
    expect(made.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [row] = await rowsOf(
      'SELECT token_hash, purpose, max_uses, use_count FROM invitations WHERE id = $1',
      [made.id],
    );
    expect(row.token_hash).toBe(tokenHash(t.config, made.token));
    expect(row.purpose).toBe('Rota for the autumn');
    expect(row.max_uses).toBe(1);
    expect(row.use_count).toBe(0);
    expect(made.groups).toEqual(['rota']);
  });

  it('never stores the token: not in the table, not in the audit rows', async () => {
    const who = await person(['leaders', 'rota']);
    const made = await createInvitation(deps(), who.id, GOOD());
    const rows = await rowsOf(
      `SELECT row_to_json(i)::text AS j FROM invitations i WHERE i.id = $1::uuid
       UNION ALL
       SELECT row_to_json(a)::text FROM audit_events a
        WHERE a.target_id = $1::text OR a.details::text LIKE '%' || $1::text || '%'`,
      [made.id],
    );
    expect(rows.length).toBeGreaterThan(1);
    for (const r of rows) expect(r.j).not.toContain(made.token);
    const [audit] = await rowsOf(
      "SELECT details FROM audit_events WHERE action = 'invitation_created' AND target_id = $1",
      [made.id],
    );
    expect(audit.details).toMatchObject({
      invitation_id: made.id,
      group_ids: [gid.rota],
      max_uses: 1,
    });
  });

  it('refuses a group that is not held, or not invitable', async () => {
    const who = await person(['leaders', 'rota']);
    await refuses(
      createInvitation(deps(), who.id, GOOD({ groupIds: [gid.events] })),
      400,
      'group_not_giveable',
    );
    await refuses(
      createInvitation(deps(), who.id, GOOD({ groupIds: [gid.quiet] })),
      400,
      'group_not_giveable',
    );
  });

  it('refuses a group that implies an admin group, directly and through two steps', async () => {
    const who = await person(['leaders', 'direct-admin', 'two-steps', 'mid']);
    await refuses(
      createInvitation(deps(), who.id, GOOD({ groupIds: [gid['direct-admin']] })),
      400,
      'group_not_giveable',
    );
    await refuses(
      createInvitation(deps(), who.id, GOOD({ groupIds: [gid['two-steps']] })),
      400,
      'group_not_giveable',
    );
  });

  it('refuses a group with a privileged name part, even when marked invitable', async () => {
    const who = await person(['leaders', 'owner']);
    await refuses(
      createInvitation(deps(), who.id, GOOD({ groupIds: [gid.owner] })),
      400,
      'group_not_giveable',
    );
  });

  it('refuses a group that implies an INVITE_GROUPS group', async () => {
    const who = await person(['leaders', 'helpers']);
    await refuses(
      createInvitation(deps(), who.id, GOOD({ groupIds: [gid.helpers] })),
      400,
      'group_not_giveable',
    );
  });

  it('refuses a person who may not invite, even an administrator', async () => {
    const admin = await person(['rota']);
    await t.pool.query('UPDATE users SET is_admin = true WHERE id = $1', [admin.id]);
    await refuses(createInvitation(deps(), admin.id, GOOD()), 403, 'forbidden');
  });

  it('checks the limits: groups, uses, days and the purpose', async () => {
    const who = await person(['leaders', 'rota']);
    await refuses(createInvitation(deps(), who.id, GOOD({ groupIds: [] })), 400, 'invalid_request');
    await refuses(
      createInvitation(
        deps(),
        who.id,
        GOOD({ groupIds: Array.from({ length: 21 }, (_, i) => i + 1) }),
      ),
      400,
      'invalid_request',
    );
    await refuses(createInvitation(deps(), who.id, GOOD({ maxUses: 0 })), 400, 'invalid_request');
    await refuses(createInvitation(deps(), who.id, GOOD({ maxUses: 101 })), 400, 'invalid_request');
    await refuses(createInvitation(deps(), who.id, GOOD({ maxUses: 1.5 })), 400, 'invalid_request');
    await refuses(createInvitation(deps(), who.id, GOOD({ days: 0 })), 400, 'invalid_request');
    await refuses(createInvitation(deps(), who.id, GOOD({ days: 31 })), 400, 'invalid_request');
    await refuses(
      createInvitation(deps(), who.id, GOOD({ purpose: '   ' })),
      400,
      'invalid_request',
    );
    await refuses(
      createInvitation(deps(), who.id, GOOD({ purpose: 'x'.repeat(101) })),
      400,
      'invalid_request',
    );
  });

  it('accepts digit strings for the numbers, as a form sends them', async () => {
    const who = await person(['leaders', 'rota']);
    const made = await createInvitation(
      deps(),
      who.id,
      GOOD({ maxUses: '3', days: '30', groupIds: [String(gid.rota)] }),
    );
    const [row] = await rowsOf(
      "SELECT max_uses, expires_at > now() + interval '29 days' AS long FROM invitations WHERE id = $1",
      [made.id],
    );
    expect(row.max_uses).toBe(3);
    expect(row.long).toBe(true);
  });

  it('removes control and bidi characters from the purpose', () => {
    expect(cleanPurpose('Rota\u202E\u0000 ok')).toBe('Rota ok');
  });

  it('allows at most 50 open invitations per leader', async () => {
    const who = await person(['leaders', 'rota']);
    await t.pool.query(
      `INSERT INTO invitations (token_hash, purpose, inviter_id, max_uses, expires_at)
       SELECT 'bulk-' || g, 'Bulk', $1, 1, now() + interval '1 day' FROM generate_series(1, 50) g`,
      [who.id],
    );
    await refuses(
      createInvitation(deps(), who.id, GOOD({ groupIds: [String(gid.rota)] })),
      409,
      'limit_reached',
    );
    // Ended ones do not count: a revoked one frees a place.
    await t.pool.query(
      `UPDATE invitations SET revoked_at = now() WHERE inviter_id = $1 AND token_hash = 'bulk-1'`,
      [who.id],
    );
    await createInvitation(deps(), who.id, GOOD({ groupIds: [String(gid.rota)] }));
  });

  it('makes no second invitation for the same form', async () => {
    const who = await person(['leaders', 'rota']);
    await createInvitation(deps(), who.id, GOOD({ formId: 'form-one' }));
    await refuses(
      createInvitation(deps(), who.id, GOOD({ formId: 'form-one' })),
      409,
      'duplicate_form',
    );
    const [{ n }] = await rowsOf(
      'SELECT count(*)::int AS n FROM invitations WHERE inviter_id = $1 AND form_id IS NOT NULL',
      [who.id],
    );
    expect(n).toBe(1);
  });

  it('is off while the feature is off', async () => {
    const leaderOff = await person(['leaders', 'rota']);
    await refuses(
      createInvitation({ pool: off.pool, config: off.config }, leaderOff.id, GOOD()),
      404,
      'feature_disabled',
    );
  });
});

describe("the leader's own invitations", () => {
  it('lists only their own, newest first, with groups, uses and state', async () => {
    const mine = await person(['leaders', 'rota']);
    const other = await person(['leaders', 'rota']);
    const first = await createInvitation(deps(), mine.id, GOOD({ groupIds: [String(gid.rota)] }));
    const second = await createInvitation(
      deps(),
      mine.id,
      GOOD({ purpose: 'Second', groupIds: [String(gid.rota)] }),
    );
    await createInvitation(deps(), other.id, GOOD({ groupIds: [String(gid.rota)] }));
    const list = await listInvitations(deps(), mine.id);
    expect(list.map((r) => r.id)).toEqual([second.id, first.id]);
    expect(list[0]).toMatchObject({
      purpose: 'Second',
      groups: ['rota'],
      state: 'open',
      use_count: 0,
    });
    expect(list[0]).not.toHaveProperty('token_hash');
  });

  it('shows the state of revoked, used and expired invitations', async () => {
    const who = await person(['leaders', 'rota']);
    const revoked = await insertInvitation({ inviter: who.id, revoked: '0 days' });
    const used = await insertInvitation({ inviter: who.id, uses: 1, maxUses: 1 });
    const expired = await insertInvitation({ inviter: who.id, expires: '-1 days' });
    const states = Object.fromEntries(
      (await listInvitations(deps(), who.id)).map((r) => [r.id, r.state]),
    );
    expect(states[revoked]).toBe('revoked');
    expect(states[used]).toBe('used');
    expect(states[expired]).toBe('expired');
  });

  it('does not list an invitation that ended over 30 days ago', async () => {
    const who = await person(['leaders', 'rota']);
    const oldExpired = await insertInvitation({ inviter: who.id, expires: '-31 days' });
    const recentExpired = await insertInvitation({ inviter: who.id, expires: '-29 days' });
    const oldRevoked = await insertInvitation({
      inviter: who.id,
      expires: '7 days',
      revoked: '-31 days',
    });
    const ids = (await listInvitations(deps(), who.id)).map((r) => r.id);
    expect(ids).toContain(recentExpired);
    expect(ids).not.toContain(oldExpired);
    expect(ids).not.toContain(oldRevoked);
  });

  it("keeps another leader's invitation out of reach: not found", async () => {
    const owner = await person(['leaders', 'rota']);
    const stranger = await person(['leaders', 'rota']);
    const made = await createInvitation(deps(), owner.id, GOOD({ groupIds: [String(gid.rota)] }));
    await refuses(getInvitation(deps(), stranger.id, made.id), 404, 'not_found');
    await refuses(revokeInvitation(deps(), stranger.id, made.id), 404, 'not_found');
    await refuses(getInvitation(deps(), owner.id, 'not-a-uuid'), 404, 'not_found');
    const [{ revoked_at }] = await rowsOf('SELECT revoked_at FROM invitations WHERE id = $1', [
      made.id,
    ]);
    expect(revoked_at).toBeNull();
  });

  it('revokes once, is final, and is idempotent in its audit', async () => {
    const who = await person(['leaders', 'rota']);
    const made = await createInvitation(deps(), who.id, GOOD({ groupIds: [String(gid.rota)] }));
    expect(await revokeInvitation(deps(), who.id, made.id)).toEqual({ changed: true });
    expect(await revokeInvitation(deps(), who.id, made.id)).toEqual({ changed: false });
    const [{ n }] = await rowsOf(
      "SELECT count(*)::int AS n FROM audit_events WHERE action = 'invitation_revoked' AND target_id = $1",
      [made.id],
    );
    expect(n).toBe(1);
    const [row] = await listInvitations(deps(), who.id).then((rows) =>
      rows.filter((r) => r.id === made.id),
    );
    expect(row.state).toBe('revoked');
  });
});

describe('cleanup of ended invitations', () => {
  it('deletes invitations that ended over 30 days ago, and keeps the rest', async () => {
    const who = await person(['leaders', 'rota']);
    const old = await insertInvitation({ inviter: who.id, expires: '-31 days' });
    const recent = await insertInvitation({ inviter: who.id, expires: '-29 days' });
    const oldRevoked = await insertInvitation({
      inviter: who.id,
      expires: '7 days',
      revoked: '-31 days',
    });
    const deleted = await deleteEndedInvitations(t.pool, new Date());
    expect(deleted).toBeGreaterThanOrEqual(2);
    const left = (await rowsOf('SELECT id FROM invitations WHERE inviter_id = $1', [who.id])).map(
      (r) => r.id,
    );
    expect(left).toContain(recent);
    expect(left).not.toContain(old);
    expect(left).not.toContain(oldRevoked);
    // The group rows go with their invitation.
    const [{ n }] = await rowsOf(
      'SELECT count(*)::int AS n FROM invitation_groups WHERE invitation_id = $1',
      [old],
    );
    expect(n).toBe(0);
  });
});

describe('administrators: the admin API', () => {
  it('refuses invitable for a privileged name, on create and on rename', async () => {
    const created = await t.api('POST', '/groups', {
      body: { name: 'office/boss-admin', invitable: true },
    });
    expect(created.status).toBe(409);
    expect(JSON.stringify(created.body)).toContain('group_not_invitable');

    const ok = await t.api('POST', '/groups', { body: { name: 'pantry', invitable: true } });
    expect(ok.status).toBe(201);
    expect(ok.body.invitable).toBe(true);

    const renamed = await t.api('PATCH', '/groups/pantry', {
      body: { name: 'office/pantry-admin' },
    });
    expect(renamed.status).toBe(409);
    expect(JSON.stringify(renamed.body)).toContain('group_not_invitable');

    const turnedOff = await t.api('PATCH', '/groups/pantry', {
      body: { invitable: false, name: 'office/pantry-admin' },
    });
    expect(turnedOff.status).toBe(200);
    expect(turnedOff.body).toMatchObject({ name: 'office/pantry-admin', invitable: false });
  });

  it('writes the invitable field into the group audit row', async () => {
    const rows = await rowsOf(
      "SELECT details FROM audit_events WHERE action = 'admin.updateGroup' AND details::text LIKE '%invitable%'",
    );
    expect(rows.length).toBeGreaterThan(0);
  });

  it('lists invitations, newest first and paged, with no token, and revokes one', async () => {
    const who = await person(['leaders', 'rota']);
    const made = await createInvitation(
      deps(),
      who.id,
      GOOD({ groupIds: [String(gid.rota)], purpose: 'For admins' }),
    );
    const list = await t.api('GET', '/invitations?limit=1');
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.next_cursor).toEqual(expect.any(String));
    const body = JSON.stringify(list.body);
    expect(body).not.toContain(made.token);
    expect(body).not.toContain('token');

    const all = await t.api('GET', '/invitations?limit=200');
    const mine = all.body.items.find((/** @type {any} */ i) => i.id === made.id);
    expect(mine).toMatchObject({
      inviter_id: who.id,
      purpose: 'For admins',
      groups: ['rota'],
      state: 'open',
    });

    const second = await t.api('GET', `/invitations?limit=200&cursor=${list.body.next_cursor}`);
    expect(second.status).toBe(200);
    expect(second.body.items.map((/** @type {any} */ i) => i.id)).not.toContain(
      list.body.items[0].id,
    );

    const revoked = await t.api('DELETE', `/invitations/${made.id}`);
    expect(revoked.status).toBe(204);
    const again = await t.api('DELETE', `/invitations/${made.id}`);
    expect(again.status).toBe(204);
    const missing = await t.api('DELETE', `/invitations/${randomUUID()}`);
    expect(missing.status).toBe(404);
    // The contract declares the id a UUID, so the router refuses the other shape before the handler.
    const malformed = await t.api('DELETE', '/invitations/not-a-uuid');
    expect(malformed.status).toBe(400);
    const [{ state }] = (await t.api('GET', '/invitations?limit=200')).body.items.filter(
      (/** @type {any} */ i) => i.id === made.id,
    );
    expect(state).toBe('revoked');
  });

  it('refuses a bad cursor', async () => {
    const res = await t.api('GET', '/invitations?cursor=bm90LWpzb24');
    expect(res.status).toBe(400);
  });
});

describe("the leader's pages", () => {
  it('shows the Invitations section only to a leader', async () => {
    const who = await leader();
    const page = await who.b.go(`${t.issuer}/account`);
    expect(page.body).toContain('Make and manage invitations');
    const plain = await person(['rota']);
    const plainAuth = await enroll(plain);
    const plainB = await signIn(plainAuth);
    expect((await plainB.go(`${t.issuer}/account`)).body).not.toContain(
      'Make and manage invitations',
    );
  });

  it('sends a person who may not invite back to the account page', async () => {
    const plain = await person(['rota']);
    const b = await signIn(await enroll(plain));
    const page = await b.go(`${t.issuer}/account/invitations`);
    expect(page.finalUrl).toBe(`${t.issuer}/account`);
  });

  it('lists the giveable groups on the form, escaped, and no others', async () => {
    const who = await leader();
    const { body } = await who.b.go(`${t.issuer}/account/invitations`);
    const box = (/** @type {number} */ id) => `name="groups" value="${id}"`;
    expect(body).toContain(box(gid.rota));
    expect(body).toContain(box(gid['rota-plus']));
    expect(body).not.toContain(box(gid.helpers));
    expect(body).not.toContain(box(gid.quiet));
    expect(body).not.toContain(box(gid.owner));
    expect(body).toContain('&#60;i&#62;lounge&#60;/i&#62;');
    expect(body).not.toContain('<i>lounge</i>');
  });

  it('says that an administrator must mark a group when none can be given', async () => {
    const who = await leader(['leaders']);
    const { body } = await who.b.go(`${t.issuer}/account/invitations`);
    expect(body).toContain('An administrator must mark a group as invitable first.');
    expect(body).not.toContain('name="purpose"');
  });

  it('makes a link with a fresh proof, shows it once with a QR code, and refuses a reload', async () => {
    const who = await leader();
    const { csrf, form } = await formOf(who.b);
    const before = await rowsOf(
      'SELECT count(*)::int AS n FROM invitations WHERE inviter_id = $1',
      [who.id],
    );
    const made = await post(who.b, '/account/invitations', {
      csrf,
      form,
      purpose: 'Rota for the autumn',
      groups: String(gid.rota),
      max_uses: '1',
      days: '7',
    });
    expect(made.res.status).toBe(200);
    const token = /\/invite\/([A-Za-z0-9_-]{43})/.exec(made.body)?.[1];
    expect(token, 'the link is on the result page').toBeTruthy();
    expect(made.body).toContain('data:image/svg+xml');
    expect(made.body).toContain('The link is shown only now');
    expect(made.body).toContain('Rota for the autumn');

    const after = await rowsOf('SELECT count(*)::int AS n FROM invitations WHERE inviter_id = $1', [
      who.id,
    ]);
    expect(after[0].n).toBe(before[0].n + 1);
    const [row] = await rowsOf('SELECT token_hash FROM invitations WHERE token_hash = $1', [
      tokenHash(t.config, String(token)),
    ]);
    expect(row).toBeTruthy();

    // Reloading the result is the same post with the same form id: no second link.
    const reload = await post(who.b, '/account/invitations', {
      csrf,
      form,
      purpose: 'Rota for the autumn',
      groups: String(gid.rota),
      max_uses: '1',
      days: '7',
    });
    expect(reload.finalUrl).toContain('notice=invitations_notice_repeat');
    expect(reload.body).toContain('already made');
    const final = await rowsOf('SELECT count(*)::int AS n FROM invitations WHERE inviter_id = $1', [
      who.id,
    ]);
    expect(final[0].n).toBe(after[0].n);
  });

  it('asks for a fresh proof before it makes a link', async () => {
    const who = await leader();
    const { csrf, form } = await formOf(who.b);
    // Confirmed long ago, and the browser without its fresh cookie: no proof of any kind.
    await t.pool.query(
      "UPDATE users SET last_email_verified_at = now() - interval '1 day' WHERE id = $1",
      [who.id],
    );
    const cookie = who.b
      .cookieHeader(`${t.issuer}/account`)
      .split('; ')
      .filter((c) => !c.startsWith('tunnus_acct_fresh='))
      .join('; ');
    const res = await fetch(`${t.issuer}/account/invitations`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': FORM, cookie },
      body: new URLSearchParams({
        csrf,
        form,
        purpose: 'Nope',
        groups: String(gid.rota),
        max_uses: '1',
        days: '7',
      }),
    });
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain('name="next" value="invitations"');
    expect(body).not.toContain('/invite/');
    const [{ n }] = await rowsOf(
      "SELECT count(*)::int AS n FROM invitations WHERE purpose = 'Nope'",
    );
    expect(n).toBe(0);
  });

  it('refuses a form id it did not issue', async () => {
    const who = await leader();
    const { csrf } = await formOf(who.b);
    const res = await post(who.b, '/account/invitations', {
      csrf,
      form: 'not-sealed',
      purpose: 'Forged',
      groups: String(gid.rota),
      max_uses: '1',
      days: '7',
    });
    expect(res.finalUrl).toContain('error=invitations_err_form');
    const [{ n }] = await rowsOf(
      "SELECT count(*)::int AS n FROM invitations WHERE purpose = 'Forged'",
    );
    expect(n).toBe(0);
  });

  it('shows the form again, with its message, when a value is refused', async () => {
    const who = await leader();
    const { csrf, form } = await formOf(who.b);
    const res = await post(who.b, '/account/invitations', {
      csrf,
      form,
      purpose: 'Too many',
      groups: String(gid.rota),
      max_uses: '999',
      days: '7',
    });
    expect(res.res.status).toBe(400);
    expect(res.body).toContain('Check the purpose, the groups');
  });

  it('refuses a group it may not give through the form, with a message', async () => {
    const who = await leader(['leaders', 'rota']);
    const { csrf, form } = await formOf(who.b);
    const res = await post(who.b, '/account/invitations', {
      csrf,
      form,
      purpose: 'Events',
      groups: String(gid.events),
      max_uses: '1',
      days: '7',
    });
    expect(res.res.status).toBe(400);
    expect(res.body).toContain('You cannot give one of the chosen groups.');
  });

  it('escapes the purpose everywhere it is shown', async () => {
    const who = await leader();
    const { csrf, form } = await formOf(who.b);
    const made = await post(who.b, '/account/invitations', {
      csrf,
      form,
      purpose: '<img src=x onerror=alert(1)>',
      groups: String(gid.rota),
      max_uses: '1',
      days: '7',
    });
    expect(made.body).not.toContain('<img src=x');
    expect(made.body).toContain('&#60;img src=x onerror=alert(1)&#62;');
    const list = await who.b.go(`${t.issuer}/account/invitations`);
    expect(list.body).not.toContain('<img src=x');
    expect(list.body).toContain('&#60;img src=x');
  });

  it('shows one invitation, and revokes it from its page', async () => {
    const who = await leader();
    const { csrf, form } = await formOf(who.b);
    const made = await post(who.b, '/account/invitations', {
      csrf,
      form,
      purpose: 'To revoke',
      groups: String(gid.rota),
      max_uses: '1',
      days: '7',
    });
    expect(made.res.status).toBe(200);
    const [row] = await rowsOf(
      "SELECT id FROM invitations WHERE purpose = 'To revoke' AND inviter_id = $1",
      [who.id],
    );
    const detail = await who.b.go(`${t.issuer}/account/invitations/${row.id}`);
    expect(detail.res.status).toBe(200);
    expect(detail.body).toContain('To revoke');
    expect(detail.body).toContain('Revoke invitation');

    const revoked = await post(who.b, `/account/invitations/${row.id}/revoke`, {
      csrf: (await formOf(who.b)).csrf,
    });
    expect(revoked.finalUrl).toContain('notice=invitations_notice_revoked');
    const after = await who.b.go(`${t.issuer}/account/invitations/${row.id}`);
    expect(after.body).toContain('This invitation is revoked.');
    expect(after.body).not.toContain('Revoke invitation');
  });

  it("answers another leader's invitation with the not-found page", async () => {
    const owner = await leader();
    const stranger = await leader();
    const { csrf, form } = await formOf(owner.b);
    await post(owner.b, '/account/invitations', {
      csrf,
      form,
      purpose: 'Private',
      groups: String(gid.rota),
      max_uses: '1',
      days: '7',
    });
    const [row] = await rowsOf("SELECT id FROM invitations WHERE purpose = 'Private'");
    const res = await stranger.b.go(`${t.issuer}/account/invitations/${row.id}`);
    expect(res.res.status).toBe(404);
    expect(res.body).toContain('This page is not available.');
    const revoke = await post(stranger.b, `/account/invitations/${row.id}/revoke`, {
      csrf: (await formOf(stranger.b)).csrf,
    });
    expect(revoke.res.status).toBe(404);
    const [{ revoked_at }] = await rowsOf('SELECT revoked_at FROM invitations WHERE id = $1', [
      row.id,
    ]);
    expect(revoked_at).toBeNull();
  });

  it('refuses a cross-site post', async () => {
    const who = await leader();
    const { csrf, form } = await formOf(who.b);
    const res = await fetch(`${t.issuer}/account/invitations`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': FORM,
        cookie: who.b.cookieHeader(`${t.issuer}/account`),
        origin: 'https://evil.example',
      },
      body: new URLSearchParams({
        csrf,
        form,
        purpose: 'Cross',
        groups: String(gid.rota),
        max_uses: '1',
        days: '7',
      }),
    });
    expect(res.status).toBe(403);
    const [{ n }] = await rowsOf(
      "SELECT count(*)::int AS n FROM invitations WHERE purpose = 'Cross'",
    );
    expect(n).toBe(0);
  });
});

describe('with the feature off', () => {
  it('answers every invitation route with 404', async () => {
    for (const path of [
      '/account/invitations',
      '/account/invitations/7c9e6679-7425-40de-944b-e07fc1f90ae7',
    ]) {
      const res = await fetch(`${off.issuer}${path}`, { redirect: 'manual' });
      expect(res.status, path).toBe(404);
    }
    const post404 = await fetch(`${off.issuer}/account/invitations`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': FORM },
      body: new URLSearchParams({ csrf: 'x', purpose: 'Off' }),
    });
    expect(post404.status).toBe(404);
  });
});
