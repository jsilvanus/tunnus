import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteEndedRecoveryLinks } from '../src/jobs/cleanup.js';
import { createSubscription } from '../src/subjects/events.js';
import { findOpenRecoveryLink, mayRecover, recoveryTokenHash } from '../src/recovery.js';
import { unseal } from '../src/web/sealed.js';
import * as passkeys from '../src/passkeys.js';
import { createAuthenticator } from './helpers/authenticator.js';
import { startAdmin } from './helpers/admin.js';
import { browser, REDIRECT, startTunnus } from './helpers/harness.js';

/**
 * Account recovery and reactivation (docs/invitations-plan.md, phase 4), end to end: the maker rule
 * and its refusals, the link's life (expiry, replacement, replay, races), what using it ends, the
 * second passkey prompt and the last passkey, the leader's people page, reactivation, the cleanup
 * and the migrations. A person who needs a recovery has no address (the rule), so the targets here
 * are invited people without one.
 */

const FORM = 'application/x-www-form-urlencoded';
const SUBJECTS_URL = 'https://subjects.example.org/hook';
const INVALID_TEXT = 'stop working';

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let off;

beforeAll(async () => {
  t = await startAdmin({
    schema: 'tunnus_recovery_it',
    hostname: 'localhost',
    env: {
      PASSKEYS_ENABLED: 'true',
      PASSKEY_RP_ID: 'localhost',
      INVITES_ENABLED: 'true',
      INVITE_GROUPS: 'leaders',
      TRUST_PROXY: 'true',
    },
  });
  off = await startTunnus({
    schema: 'tunnus_recovery_off_it',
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

async function groups() {
  /**
   * @param {string} name
   * @param {boolean} invitable
   */
  const make = async (name, invitable) => {
    const { rows } = await t.pool.query(
      'INSERT INTO groups (name, description, invitable) VALUES ($1, $2, $3) RETURNING id',
      [name, `About ${name}`, invitable],
    );
    gid[name] = Number(rows[0].id);
  };
  await make('leaders', false);
  await make('rota', true);
  await make('events', true);
  await make('extra', true);
  await make('admin-tools', false);
  await make('admin', false);
}

let seq = 0;
let ipSeq = 0;

// Each test sends from its own forwarded address, so the per-IP limits start fresh every time.
beforeEach(() => {
  const ip = `10.1.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (/** @type {any} */ input, /** @type {RequestInit} */ init = {}) => {
    const headers = new Headers(init.headers ?? {});
    if (!headers.has('x-forwarded-for')) headers.set('x-forwarded-for', ip);
    return real(input, { ...init, headers });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const rowsOf = async (/** @type {string} */ sql, /** @type {unknown[]} */ params = []) =>
  (await t.pool.query(sql, params)).rows;
const countOf = async (/** @type {string} */ sql, /** @type {unknown[]} */ params = []) =>
  Number((await rowsOf(sql, params))[0].n);

/** A new software authenticator for the test origin. */
const newAuth = () => createAuthenticator({ rpId: 'localhost', origin: t.origin });

/**
 * @param {string} userId
 * @param {string[]} names
 */
async function addGroups(userId, names) {
  for (const n of names) {
    await t.pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)', [
      userId,
      gid[n],
    ]);
  }
}

/**
 * A person with an address, confirmed now.
 * @param {string[]} names
 * @param {{ name?: string, joinedByInvite?: boolean }} [o]
 */
async function person(names = [], o = {}) {
  const email = `member-${++seq}@example.org`;
  const name = o.name ?? `Member ${seq}`;
  const { rows } = await t.pool.query(
    `INSERT INTO users (email, display_name, last_email_verified_at, joined_by_invite)
     VALUES ($1, $2, now(), $3) RETURNING id`,
    [email, name, o.joinedByInvite ?? false],
  );
  const id = /** @type {string} */ (rows[0].id);
  await addGroups(id, names);
  return { id, email, displayName: name };
}

/**
 * A person who joined by invitation and has no address (the shape phase 3 makes).
 * @param {string[]} names
 * @param {{ name?: string, inviter?: string | null }} [o]
 */
async function invitee(names = [], o = {}) {
  const name = o.name ?? `Invitee ${++seq}`;
  const { rows } = await t.pool.query(
    `INSERT INTO users (email, display_name, joined_by_invite, invited_by, status)
     VALUES (NULL, $1, true, $2, 'active') RETURNING id`,
    [name, o.inviter ?? null],
  );
  const id = /** @type {string} */ (rows[0].id);
  await addGroups(id, names);
  return { id, email: null, displayName: name };
}

/**
 * Add a passkey for `user` through the core functions.
 * @param {{ id: string, email: string | null, displayName: string }} user
 * @param {ReturnType<typeof newAuth>} [auth]
 */
async function enroll(user, auth = newAuth()) {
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
 * Sign a browser in to /account with a passkey. This also makes the browser fresh.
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
 * A leader with an address, enrolled and signed in, holding the named groups.
 * @param {string[]} names
 * @param {string} [name]
 */
async function leader(names = ['leaders', 'rota', 'events', 'extra'], name) {
  const who = await person(names, { name, joinedByInvite: false });
  const auth = await enroll(who);
  return { ...who, auth, b: await signIn(auth) };
}

/**
 * An invited person without an address, with one passkey: the target of a recovery.
 * @param {string[]} names
 * @param {{ name?: string, inviter?: string | null }} [o]
 */
async function target(names = ['rota'], o = {}) {
  const who = await invitee(names, o);
  const auth = await enroll(who);
  return { ...who, auth };
}

/**
 * A form POST from a browser that follows redirects.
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

/** The CSRF token of a page's forms (the first one). */
const csrfOf = (/** @type {string} */ body) => /name="csrf" value="([^"]+)"/.exec(body)?.[1] ?? '';

/** The CSRF token of the signed-in account page, which always has forms. */
async function csrfOfAccount(/** @type {ReturnType<typeof browser>} */ b) {
  return csrfOf((await b.go(`${t.issuer}/account`)).body);
}

/**
 * The leader makes a recovery link for `targetId` from the people page.
 * @param {Awaited<ReturnType<typeof leader>>} who
 * @param {string} targetId
 */
async function makeLink(who, targetId) {
  const res = await post(who.b, `/account/invitations/people/${targetId}/recovery`, {
    csrf: await csrfOfAccount(who.b),
  });
  const token = /\/recover\/([A-Za-z0-9_-]+)/.exec(res.body)?.[1] ?? null;
  return { status: res.res.status, token, body: res.body };
}

/** The first page of a link, as a visitor sees it. */
const preview = (/** @type {string} */ token) =>
  fetch(`${t.issuer}/recover/${token}`, { redirect: 'manual' });

/**
 * The browser's start of a recovery: "Continue", then the passkey page's CSRF token.
 * @param {string} token
 * @param {ReturnType<typeof newAuth>} [auth]
 */
async function startRecovery(token, auth = newAuth()) {
  const b = browser('en');
  const cont = await b.post(`${t.issuer}/recover/${token}`, {});
  const csrf = /data-csrf="([^"]+)"/.exec(cont.body)?.[1];
  if (!csrf) throw new Error(`no passkey page (status ${cont.res.status})`);
  const cookie = b.cookieHeader(`${t.issuer}/recover/${token}`);
  return { token, cookie, csrf, auth };
}

/**
 * The options, then the answer, for a started recovery.
 * @param {Awaited<ReturnType<typeof startRecovery>>} flow
 * @param {{ response?: string, csrf?: string }} [o]
 */
async function finishRecovery(flow, o = {}) {
  const opts = await fetch(`${t.issuer}/recover/${flow.token}/passkey/options`, {
    method: 'POST',
    headers: { cookie: flow.cookie, 'x-csrf-token': flow.csrf },
  });
  if (!opts.ok) return { status: opts.status, location: null, cookies: [], body: '' };
  const options = await opts.json();
  const response = o.response ?? JSON.stringify(flow.auth.register(options));
  const res = await fetch(`${t.issuer}/recover/${flow.token}/passkey`, {
    method: 'POST',
    headers: { 'content-type': FORM, cookie: flow.cookie },
    body: new URLSearchParams({ response, csrf: o.csrf ?? flow.csrf }),
    redirect: 'manual',
  });
  return {
    status: res.status,
    location: res.headers.get('location'),
    cookies: res.headers.getSetCookie(),
    body: await res.text(),
  };
}

/**
 * Does this passkey sign in to /account? (A passkey that is no longer stored does not.)
 * @param {ReturnType<typeof newAuth>} auth
 */
async function signInWorks(auth) {
  const b = browser('en');
  const options = JSON.parse(
    (await b.go(`${t.issuer}/account/login/passkey/options`, { method: 'POST' })).body,
  );
  const done = await b.go(`${t.issuer}/account/login/passkey`, {
    method: 'POST',
    headers: { 'content-type': FORM },
    body: new URLSearchParams({ response: JSON.stringify(auth.get(options)) }),
  });
  return done.finalUrl === `${t.issuer}/account`;
}

/**
 * Sign in to the test client with a passkey, the way the other test files do. True when the
 * relying party is reached.
 * @param {ReturnType<typeof newAuth>} auth
 */
async function oidcSignIn(auth) {
  const b = browser('en');
  const { page } = await t.startAuth(b, {});
  const path = /** @type {string} */ (t.interactionPath(page.body));
  const options = JSON.parse(
    (await b.go(`${t.origin}${path}/passkey/options`, { method: 'POST' })).body,
  );
  const done = await b.post(`${t.origin}${path}/passkey`, {
    response: JSON.stringify(auth.get(options)),
  });
  return done.finalUrl.startsWith(REDIRECT);
}

/**
 * A link row written directly, for the time-based cases.
 * @param {string} userId
 * @param {string} createdBy
 * @param {string | null} usedAt an SQL expression, or null for unused
 */
async function linkRow(userId, createdBy, usedAt) {
  const { rows } = await t.pool.query(
    `INSERT INTO recovery_links (token_hash, user_id, created_by, expires_at, used_at)
     VALUES ($1, $2, $3, now() + interval '1 day', ${usedAt ?? 'NULL'}) RETURNING id`,
    [randomUUID(), userId, createdBy],
  );
  return String(rows[0].id);
}

describe('making a link: who may', () => {
  it('lets a leader with the target groups make a link, and refuses a leader who lacks one of them', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const made = await makeLink(boss, someone.id);
    expect(made.token).toBeTruthy();
    expect(made.body).toContain('valid for 24 hours');

    const other = await leader(['leaders', 'events']);
    const refused = await makeLink(other, someone.id);
    expect(refused.token).toBeNull();
    expect(
      await countOf('SELECT count(*)::int AS n FROM recovery_links WHERE user_id = $1', [
        someone.id,
      ]),
    ).toBe(1);
  });

  it('refuses a leader who is not in INVITE_GROUPS, even when they are an administrator', async () => {
    const plain = await person(['rota', 'events']);
    await t.pool.query('UPDATE users SET is_admin = true WHERE id = $1', [plain.id]);
    const b = await signIn(await enroll(plain));
    const someone = await target(['rota']);
    const res = await post(b, `/account/invitations/people/${someone.id}/recovery`, {
      csrf: await csrfOfAccount(b),
    });
    expect(res.finalUrl).toBe(`${t.issuer}/account`);
    expect(
      await countOf('SELECT count(*)::int AS n FROM recovery_links WHERE user_id = $1', [
        someone.id,
      ]),
    ).toBe(0);
  });

  it('refuses a person with an address, a disabled one, one waiting for approval, and an administrator', async () => {
    const boss = await leader(['leaders', 'rota']);
    const withAddress = await target(['rota'], { inviter: boss.id });
    await t.pool.query(
      "UPDATE users SET email = 'new@example.org', last_email_verified_at = now() WHERE id = $1",
      [withAddress.id],
    );
    expect((await makeLink(boss, withAddress.id)).token).toBeNull();

    const disabled = await target(['rota'], { inviter: boss.id });
    await t.pool.query("UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = $1", [
      disabled.id,
    ]);
    expect((await makeLink(boss, disabled.id)).token).toBeNull();

    const pending = await target(['rota'], { inviter: boss.id });
    await t.pool.query(
      "UPDATE users SET status = 'disabled', pending_approval = true WHERE id = $1",
      [pending.id],
    );
    expect((await makeLink(boss, pending.id)).token).toBeNull();

    const admin = await target(['rota'], { inviter: boss.id });
    await t.pool.query(
      "UPDATE users SET is_admin = true, email = 'admin-target@example.org' WHERE id = $1",
      [admin.id],
    );
    expect((await makeLink(boss, admin.id)).token).toBeNull();
    expect(
      await countOf('SELECT count(*)::int AS n FROM recovery_links WHERE created_by = $1', [
        boss.id,
      ]),
    ).toBe(0);
  });

  it('refuses a person in the admin group, one holding a group the leader may not give, and the leader themself', async () => {
    const boss = await leader(['leaders', 'rota', 'events']);
    const inAdmin = await target(['rota', 'admin'], { inviter: boss.id });
    expect((await makeLink(boss, inAdmin.id)).token).toBeNull();

    const stronger = await target(['rota', 'admin-tools'], { inviter: boss.id });
    expect((await makeLink(boss, stronger.id)).token).toBeNull();

    expect((await makeLink(boss, boss.id)).token).toBeNull();
  });

  it('lets only the person who invited a target with no groups make the link', async () => {
    const boss = await leader(['leaders', 'rota']);
    const bystander = await leader(['leaders', 'rota']);
    const bare = await invitee([], { inviter: boss.id });
    expect((await makeLink(bystander, bare.id)).token).toBeNull();
    expect((await makeLink(boss, bare.id)).token).toBeTruthy();
  });

  it('refuses a target with no groups and no inviter left', async () => {
    const boss = await leader(['leaders', 'rota']);
    const orphan = await invitee([], { inviter: null });
    expect((await makeLink(boss, orphan.id)).token).toBeNull();
  });

  it('refuses an unknown person, and answers 404 while invitations are off', async () => {
    const boss = await leader(['leaders', 'rota']);
    expect((await makeLink(boss, randomUUID())).token).toBeNull();
    const page = await fetch(`${off.issuer}/account/invitations/people`, { redirect: 'manual' });
    expect(page.status).toBe(404);
  });

  it('needs a fresh proof: a browser without one is sent to the verify page instead', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    // The fixture verifies the address just now, which is itself a fresh proof: clear it.
    await t.pool.query('UPDATE users SET last_email_verified_at = NULL WHERE id = $1', [boss.id]);
    const cookie = boss.b
      .cookieHeader(`${t.issuer}/account`)
      .split('; ')
      .filter((c) => !c.startsWith('tunnus_acct_fresh='))
      .join('; ');
    const csrf = csrfOf(await (await fetch(`${t.issuer}/account`, { headers: { cookie } })).text());
    const res = await fetch(`${t.issuer}/account/invitations/people/${someone.id}/recovery`, {
      method: 'POST',
      headers: { cookie, 'content-type': FORM },
      body: new URLSearchParams({ csrf }),
      redirect: 'manual',
    });
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain('Confirm first that it is you');
    expect(body).not.toContain('/recover/');
    expect(
      await countOf('SELECT count(*)::int AS n FROM recovery_links WHERE user_id = $1', [
        someone.id,
      ]),
    ).toBe(0);
  });

  it('refuses a post without the CSRF token, and a post from another site', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const noCsrf = await post(boss.b, `/account/invitations/people/${someone.id}/recovery`, {});
    expect(noCsrf.res.status).toBe(403);
    const cross = await fetch(`${t.issuer}/account/invitations/people/${someone.id}/recovery`, {
      method: 'POST',
      headers: {
        cookie: boss.b.cookieHeader(`${t.issuer}/account`),
        'content-type': FORM,
        'sec-fetch-site': 'cross-site',
      },
      body: new URLSearchParams({ csrf: await csrfOfAccount(boss.b) }),
      redirect: 'manual',
    });
    expect(cross.status).toBe(403);
    expect(
      await countOf('SELECT count(*)::int AS n FROM recovery_links WHERE user_id = $1', [
        someone.id,
      ]),
    ).toBe(0);
  });
});

describe('the link itself', () => {
  it('lasts 24 hours, stores only its hash, and the token never appears in the audit log', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    const [row] = await rowsOf(
      'SELECT token_hash, extract(epoch FROM expires_at - created_at) AS life FROM recovery_links WHERE user_id = $1',
      [someone.id],
    );
    expect(row.token_hash).toBe(recoveryTokenHash(t.config, token));
    expect(Number(row.life)).toBeGreaterThan(86_399);
    expect(Number(row.life)).toBeLessThan(86_401);
    const audit = JSON.stringify(
      await rowsOf('SELECT action, target_id, details::text AS details FROM audit_events'),
    );
    expect(audit).not.toContain(token);
    expect(audit).not.toContain(row.token_hash);
    expect(audit).toContain('recovery_link_created');
  });

  it('replaces the earlier unused link for the same person; the old link stops working', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const first = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    const second = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    expect((await preview(first)).status).toBe(404);
    expect((await preview(second)).status).toBe(200);
    expect(
      await countOf('SELECT count(*)::int AS n FROM recovery_links WHERE user_id = $1', [
        someone.id,
      ]),
    ).toBe(1);
  });

  it('shows whose account it is and uses nothing; every unusable link gets the same invalid page', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id, name: 'Anna Example' });
    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    const before = await countOf('SELECT count(*)::int AS n FROM passkeys');
    const page = await preview(token);
    const body = await page.text();
    expect(page.status).toBe(200);
    expect(body).toContain('Anna Example');
    expect(body).toContain(INVALID_TEXT);
    expect(await countOf('SELECT count(*)::int AS n FROM passkeys')).toBe(before);
    expect(
      await countOf('SELECT count(*)::int AS n FROM recovery_links WHERE used_at IS NOT NULL'),
    ).toBe(0);

    const unknown = await preview('no-such-link');
    const invalidBody = await unknown.text();
    expect(unknown.status).toBe(404);
    await t.pool.query(
      "UPDATE recovery_links SET expires_at = now() - interval '1 minute' WHERE user_id = $1",
      [someone.id],
    );
    const expired = await preview(token);
    expect(expired.status).toBe(404);
    expect(await expired.text()).toBe(invalidBody);
  });

  it('sends a browser without the flow cookie back to the start of the link', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    const noCookie = await fetch(`${t.issuer}/recover/${token}/passkey`, { redirect: 'manual' });
    expect(noCookie.status).toBe(303);
    expect(noCookie.headers.get('location')).toBe(`${t.config.basePath}/recover/${token}`);
  });

  it('is invalid once used: a replay gets the invalid page and no passkey', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    expect((await finishRecovery(await startRecovery(token))).status).toBe(303);
    expect((await preview(token)).status).toBe(404);
    await expect(startRecovery(token)).rejects.toThrow();
    expect(
      await countOf('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [someone.id]),
    ).toBe(1);
  });

  it('is invalid when its leader is deleted, or lost the right to recover', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    await t.pool.query('DELETE FROM user_groups WHERE user_id = $1 AND group_id = $2', [
      boss.id,
      gid.leaders,
    ]);
    expect((await preview(token)).status).toBe(404);
    await t.pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)', [
      boss.id,
      gid.leaders,
    ]);
    expect((await preview(token)).status).toBe(200);
    await t.pool.query('DELETE FROM users WHERE id = $1', [boss.id]);
    expect((await preview(token)).status).toBe(404);
    expect(await findOpenRecoveryLink(t.pool, t.config, token)).toBeNull();
  });
});

describe('using the link', () => {
  it('replaces the passkeys: the old one stops working, the new one signs in, and every session ends', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id, name: 'Old Phone' });
    const agent = await t.pool.query(
      `INSERT INTO users (email, display_name, account_type, owner_user_id, status)
       VALUES ($1, 'Agent of the target', 'agent', $2, 'active') RETURNING id`,
      [`agent-${randomUUID()}@agents.example.org`, someone.id],
    );
    const agentId = String(agent.rows[0].id);
    expect(await oidcSignIn(someone.auth)).toBe(true);
    await t.pool.query(
      `INSERT INTO oidc_payloads (type, id, payload, expires_at)
       VALUES ('AgentSession', $1, jsonb_build_object('accountId', $2::text, 'clientId', 'x'), now() + interval '1 day')`,
      [randomUUID(), agentId],
    );
    const oldBrowser = await signIn(someone.auth);
    const oldCookie = oldBrowser.cookieHeader(`${t.issuer}/account`);
    expect(oldCookie).toContain('tunnus_account=');
    expect(
      await countOf(
        "SELECT count(*)::int AS n FROM oidc_payloads WHERE payload->>'accountId' = $1",
        [someone.id],
      ),
    ).toBeGreaterThan(0);

    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    const fresh = newAuth();
    const done = await finishRecovery(await startRecovery(token, fresh));
    expect(done.status).toBe(303);
    expect(new URL(/** @type {string} */ (done.location), t.issuer).href).toBe(
      `${t.issuer}/account`,
    );

    expect(await signInWorks(someone.auth)).toBe(false);
    expect(await signInWorks(fresh)).toBe(true);
    expect(
      await countOf(
        "SELECT count(*)::int AS n FROM oidc_payloads WHERE payload->>'accountId' = $1",
        [someone.id],
      ),
    ).toBe(0);
    expect(
      await countOf(
        "SELECT count(*)::int AS n FROM oidc_payloads WHERE payload->>'accountId' = $1",
        [agentId],
      ),
    ).toBe(0);
    expect(
      await countOf('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [someone.id]),
    ).toBe(1);
    expect(
      await countOf(
        "SELECT count(*)::int AS n FROM audit_events WHERE action = 'recovery_link_used' AND target_id = $1",
        [someone.id],
      ),
    ).toBe(1);
  });

  it('signs the browser that used the link in to /account with the new passkey', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id, name: 'Carla Example' });
    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    const done = await finishRecovery(await startRecovery(token));
    expect(done.status).toBe(303);
    const cookie = done.cookies.find((c) => c.startsWith('tunnus_account=')) ?? '';
    expect(cookie).not.toBe('');
    const page = await fetch(`${t.issuer}/account`, {
      headers: { cookie: cookie.split(';')[0] },
      redirect: 'manual',
    });
    expect(await page.text()).toContain('Carla Example');
  });

  it('refuses an account cookie issued before the recovery', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id, name: 'Dora Cookie' });
    const b = await signIn(someone.auth);
    const cookie = b.cookieHeader(`${t.issuer}/account`);
    const before = await fetch(`${t.issuer}/account`, { headers: { cookie }, redirect: 'manual' });
    expect(await before.text()).toContain('Dora Cookie');

    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    expect((await finishRecovery(await startRecovery(token))).status).toBe(303);
    const after = await fetch(`${t.issuer}/account`, { headers: { cookie }, redirect: 'manual' });
    expect(await after.text()).not.toContain('Dora Cookie');
  });

  it('sets sessions_valid_from from the app clock: the new cookie is accepted, the old one refused', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id, name: 'Erin Clock' });
    const b = await signIn(someone.auth);
    const oldCookie = b.cookieHeader(`${t.issuer}/account`);
    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    const done = await finishRecovery(await startRecovery(token));
    expect(done.status).toBe(303);
    const newCookie = (done.cookies.find((c) => c.startsWith('tunnus_account=')) ?? '').split(
      ';',
    )[0];
    expect(newCookie).not.toBe('');

    // A cookie's issue time is its expiry less the hour it lasts (ACCOUNT_SESSION_MS).
    const issuedAt = (/** @type {string} */ cookie) => {
      // Cookies are URL-encoded on the way out (express), so decode before unsealing.
      const raw = decodeURIComponent(/tunnus_account=([^;]+)/.exec(cookie)?.[1] ?? '');
      const data = unseal(t.config.keyEncryptionSecret, 'account-session', raw);
      return data.exp - 60 * 60 * 1000;
    };
    const validFrom = new Date(
      (await rowsOf('SELECT sessions_valid_from FROM users WHERE id = $1', [someone.id]))[0]
        .sessions_valid_from,
    ).getTime();
    // Set from the app clock before the new cookie was issued, after the old one.
    expect(issuedAt(oldCookie)).toBeLessThan(validFrom);
    expect(validFrom).toBeLessThanOrEqual(issuedAt(newCookie));

    const withNew = await fetch(`${t.issuer}/account`, {
      headers: { cookie: newCookie },
      redirect: 'manual',
    });
    expect(await withNew.text()).toContain('Erin Clock');
    const withOld = await fetch(`${t.issuer}/account`, {
      headers: { cookie: oldCookie },
      redirect: 'manual',
    });
    expect(await withOld.text()).not.toContain('Erin Clock');
  });

  it('exactly one of two people using one link at once succeeds', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    const [first, second] = await Promise.all([startRecovery(token), startRecovery(token)]);
    const results = await Promise.all([finishRecovery(first), finishRecovery(second)]);
    expect(results.map((r) => r.status).sort()).toEqual([303, 404]);
    expect(
      await countOf('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [someone.id]),
    ).toBe(1);
    expect(
      await countOf(
        'SELECT count(*)::int AS n FROM recovery_links WHERE user_id = $1 AND used_at IS NOT NULL',
        [someone.id],
      ),
    ).toBe(1);
  });

  it('a failed passkey uses nothing: the link stays open, the old passkey still works, and a bad token is refused', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    const flow = await startRecovery(token);
    const failed = await finishRecovery(flow, { response: 'not-a-credential' });
    expect(failed.status).toBe(400);
    expect(failed.body).toContain('The passkey could not be created');
    expect(await findOpenRecoveryLink(t.pool, t.config, token)).not.toBeNull();
    expect(
      await countOf('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [someone.id]),
    ).toBe(1);
    expect(await signInWorks(someone.auth)).toBe(true);
    const badCsrf = await finishRecovery(flow, { csrf: 'wrong' });
    expect(badCsrf.status).toBe(403);
    expect(await findOpenRecoveryLink(t.pool, t.config, token)).not.toBeNull();
  });

  it('refuses the options of one link with the flow of another', async () => {
    const boss = await leader(['leaders', 'rota']);
    const one = await target(['rota'], { inviter: boss.id });
    const two = await target(['rota'], { inviter: boss.id });
    const tokenOne = /** @type {string} */ ((await makeLink(boss, one.id)).token);
    const flow = await startRecovery(tokenOne);
    const tokenTwo = /** @type {string} */ ((await makeLink(boss, two.id)).token);
    const crossed = await fetch(`${t.issuer}/recover/${tokenTwo}/passkey/options`, {
      method: 'POST',
      headers: { cookie: flow.cookie, 'x-csrf-token': flow.csrf },
    });
    expect(crossed.status).toBe(403);
  });

  it('is refused when the target became an administrator, got a stronger group, got an address, or was disabled', async () => {
    /** @type {Array<[string, string, unknown[]]>} */
    const cases = [
      [
        'an administrator',
        "UPDATE users SET is_admin = true, email = 'became-admin@example.org' WHERE id = $1",
        [],
      ],
      [
        'a stronger group',
        'INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)',
        [gid['admin-tools']],
      ],
      [
        'an address',
        "UPDATE users SET email = 'late@example.org', last_email_verified_at = now() WHERE id = $1",
        [],
      ],
      ['disabled', "UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = $1", []],
    ];
    for (const [label, sql, extra] of cases) {
      const boss = await leader(['leaders', 'rota', 'events', 'extra']);
      const someone = await target(['rota'], { inviter: boss.id, name: `Late ${label}` });
      const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
      const flow = await startRecovery(token);
      await t.pool.query(sql, [someone.id, ...extra]);
      expect((await finishRecovery(flow)).status, label).toBe(404);
      expect(
        await countOf(
          'SELECT count(*)::int AS n FROM recovery_links WHERE user_id = $1 AND used_at IS NULL',
          [someone.id],
        ),
        label,
      ).toBe(1);
      expect(
        await countOf('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [someone.id]),
        label,
      ).toBe(1);
    }
  });

  it('is refused when the leader lost the right after the link was made', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    const flow = await startRecovery(token);
    await t.pool.query('DELETE FROM user_groups WHERE user_id = $1 AND group_id = $2', [
      boss.id,
      gid.leaders,
    ]);
    expect((await finishRecovery(flow)).status).toBe(404);
    expect(
      await countOf('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [someone.id]),
    ).toBe(1);
  });

  it('is refused once the link expires, by the database clock', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    const flow = await startRecovery(token);
    await t.pool.query(
      "UPDATE recovery_links SET expires_at = now() - interval '1 second' WHERE user_id = $1",
      [someone.id],
    );
    expect((await finishRecovery(flow)).status).toBe(404);
  });

  it('is refused when its leader was deleted (created_by is now NULL)', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const token = /** @type {string} */ ((await makeLink(boss, someone.id)).token);
    await t.pool.query('UPDATE recovery_links SET created_by = NULL WHERE user_id = $1', [
      someone.id,
    ]);
    expect(await findOpenRecoveryLink(t.pool, t.config, token)).toBeNull();
  });
});

describe('the second passkey and the last one', () => {
  it('asks a person without an address who has one passkey to add a second one, until they have two', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const b = await signIn(someone.auth);
    expect((await b.go(`${t.issuer}/account`)).body).toContain('Add a second passkey');
    expect((await b.go(`${t.issuer}/account/welcome`)).body).toContain('Add a second passkey');

    await enroll(someone, newAuth());
    expect((await b.go(`${t.issuer}/account`)).body).not.toContain('Add a second passkey');
  });

  it('does not ask a person with an address', async () => {
    const who = await person(['rota']);
    const b = await signIn(await enroll(who));
    expect((await b.go(`${t.issuer}/account`)).body).not.toContain('Add a second passkey');
  });

  it('refuses to remove the last passkey of a person without an address, and says why', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    const b = await signIn(someone.auth);
    const list = await b.go(`${t.issuer}/account/passkeys`);
    const id = /\/account\/passkeys\/([0-9a-f-]{36})\/remove/.exec(list.body)?.[1];
    expect(id).toBeTruthy();
    const res = await post(b, `/account/passkeys/${id}/remove`, { csrf: csrfOf(list.body) });
    expect(res.finalUrl).toContain('error=passkeys_err_last');
    expect(res.body).toContain('The last passkey of this account cannot be removed');
    expect(
      await countOf('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [someone.id]),
    ).toBe(1);
  });
});

describe("the leader's people page", () => {
  it('lists who may be recovered or reactivated, by name, groups and state, and never an address', async () => {
    const boss = await leader(['leaders', 'rota', 'events', 'extra']);
    const listed = await target(['rota'], { inviter: boss.id, name: 'Listed Recover' });
    const withAddress = await person(['rota'], { name: 'Hidden Address' });
    const inactive = await target(['rota'], { inviter: boss.id, name: 'Listed Inactive' });
    await t.pool.query(
      "UPDATE users SET status = 'disabled', disabled_at = now(), inactive_disabled_at = now() WHERE id = $1",
      [inactive.id],
    );
    const inactiveWithAddress = await person(['rota'], {
      name: 'Listed Inactive Address',
      joinedByInvite: true,
    });
    await t.pool.query(
      "UPDATE users SET status = 'disabled', disabled_at = now(), inactive_disabled_at = now() WHERE id = $1",
      [inactiveWithAddress.id],
    );
    const byAdmin = await invitee(['rota'], { inviter: boss.id, name: 'Hidden Admin Disabled' });
    await t.pool.query("UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = $1", [
      byAdmin.id,
    ]);
    await invitee(['rota', 'admin-tools'], { inviter: boss.id, name: 'Hidden Stronger' });
    await invitee([], { inviter: null, name: 'Hidden Orphan' });
    const pending = await invitee(['rota'], { inviter: boss.id, name: 'Hidden Pending' });
    await t.pool.query(
      "UPDATE users SET status = 'disabled', pending_approval = true WHERE id = $1",
      [pending.id],
    );
    expect(listed.id).toBeTruthy();

    const page = await boss.b.go(`${t.issuer}/account/invitations/people`);
    expect(page.res.status).toBe(200);
    expect(page.body).toContain('Listed Recover');
    expect(page.body).toContain('Listed Inactive');
    expect(page.body).toContain('Listed Inactive Address');
    expect(page.body).toContain('New sign-in link');
    expect(page.body).toContain('Reactivate account');
    for (const hidden of [
      'Hidden Address',
      'Hidden Admin Disabled',
      'Hidden Stronger',
      'Hidden Orphan',
      'Hidden Pending',
    ]) {
      expect(page.body, hidden).not.toContain(hidden);
    }
    expect(page.body).not.toContain(withAddress.email);
    expect(page.body).not.toContain(inactiveWithAddress.email);
  });

  it('is linked from the invitations page, and is not read as an invitation id', async () => {
    const boss = await leader(['leaders', 'rota']);
    expect((await boss.b.go(`${t.issuer}/account/invitations`)).body).toContain(
      '/account/invitations/people',
    );
    expect((await boss.b.go(`${t.issuer}/account/invitations/people`)).res.status).toBe(200);
  });
});

describe('reactivation', () => {
  it('reactivates a person disabled for inactivity: active again, marker cleared, user.enabled queued', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await target(['rota'], { inviter: boss.id });
    await t.pool.query(
      "UPDATE users SET status = 'disabled', disabled_at = now(), inactive_disabled_at = now() WHERE id = $1",
      [someone.id],
    );
    await createSubscription(t.pool, t.config.keyEncryptionSecret, {
      clientId: 'reactivation-test',
      url: SUBJECTS_URL,
      events: ['user.enabled'],
    });
    const res = await post(boss.b, `/account/invitations/people/${someone.id}/reactivate`, {
      csrf: await csrfOfAccount(boss.b),
    });
    expect(res.finalUrl).toContain('notice=people_notice_reactivated');
    const [row] = await rowsOf(
      'SELECT status, disabled_at, inactive_disabled_at, retention_from FROM users WHERE id = $1',
      [someone.id],
    );
    expect(row.status).toBe('active');
    expect(row.disabled_at).toBeNull();
    expect(row.inactive_disabled_at).toBeNull();
    expect(row.retention_from).not.toBeNull();
    expect(
      await countOf(
        "SELECT count(*)::int AS n FROM subject_event_outbox o JOIN subject_subscriptions s ON s.id = o.subscription_id WHERE o.event = 'user.enabled' AND o.payload->>'sub' = $1",
        [someone.id],
      ),
    ).toBe(1);
    expect(
      await countOf(
        "SELECT count(*)::int AS n FROM audit_events WHERE action = 'user_reactivated' AND target_id = $1",
        [someone.id],
      ),
    ).toBe(1);
  });

  it('refuses an account an administrator disabled (no marker), and one the leader may not give', async () => {
    const boss = await leader(['leaders', 'rota']);
    const byAdmin = await invitee(['rota'], { inviter: boss.id });
    await t.pool.query("UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = $1", [
      byAdmin.id,
    ]);
    const csrf = await csrfOfAccount(boss.b);
    const res = await post(boss.b, `/account/invitations/people/${byAdmin.id}/reactivate`, {
      csrf,
    });
    expect(res.finalUrl).toContain('error=people_err_forbidden');
    expect((await rowsOf('SELECT status FROM users WHERE id = $1', [byAdmin.id]))[0].status).toBe(
      'disabled',
    );

    const stronger = await invitee(['rota', 'admin-tools'], { inviter: boss.id });
    await t.pool.query(
      "UPDATE users SET status = 'disabled', disabled_at = now(), inactive_disabled_at = now() WHERE id = $1",
      [stronger.id],
    );
    const again = await post(boss.b, `/account/invitations/people/${stronger.id}/reactivate`, {
      csrf,
    });
    expect(again.finalUrl).toContain('error=people_err_forbidden');
    expect((await rowsOf('SELECT status FROM users WHERE id = $1', [stronger.id]))[0].status).toBe(
      'disabled',
    );
  });

  it('an administrator disabling a person through the admin API clears the inactivity marker', async () => {
    const someone = await invitee(['rota']);
    await t.pool.query(
      "UPDATE users SET status = 'disabled', disabled_at = now(), inactive_disabled_at = now() WHERE id = $1",
      [someone.id],
    );
    const res = await t.api('PATCH', `/users/${someone.id}`, { body: { status: 'disabled' } });
    expect(res.status).toBe(200);
    expect(
      (await rowsOf('SELECT inactive_disabled_at FROM users WHERE id = $1', [someone.id]))[0]
        .inactive_disabled_at,
    ).toBeNull();
  });

  it('the reactivation rule needs a leader who may give every group of the person', async () => {
    const boss = await leader(['leaders', 'rota']);
    const withAddress = await person(['rota'], { joinedByInvite: true });
    await t.pool.query(
      "UPDATE users SET status = 'disabled', disabled_at = now(), inactive_disabled_at = now() WHERE id = $1",
      [withAddress.id],
    );
    expect(await mayRecover(t.pool, boss.id, withAddress.id, t.config, { reactivate: true })).toBe(
      true,
    );
    const outsider = await leader(['leaders', 'events']);
    expect(
      await mayRecover(t.pool, outsider.id, withAddress.id, t.config, { reactivate: true }),
    ).toBe(false);
  });
});

describe('the cleanup', () => {
  it('deletes links used or expired more than a day ago, and keeps the recent ones', async () => {
    const boss = await leader(['leaders', 'rota']);
    const someone = await invitee(['rota'], { inviter: boss.id });
    const oldUsed = await linkRow(someone.id, boss.id, "now() - interval '2 days'");
    const recentUsed = await linkRow(someone.id, boss.id, "now() - interval '1 hour'");
    const oldExpired = await linkRow(someone.id, boss.id, null);
    const recentExpired = await linkRow(someone.id, boss.id, null);
    await t.pool.query(
      "UPDATE recovery_links SET expires_at = now() - interval '2 days' WHERE id = $1",
      [oldExpired],
    );
    await t.pool.query(
      "UPDATE recovery_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
      [recentExpired],
    );
    expect(await deleteEndedRecoveryLinks(t.pool)).toBeGreaterThanOrEqual(2);
    const left = (
      await rowsOf('SELECT id FROM recovery_links WHERE user_id = $1', [someone.id])
    ).map((r) => r.id);
    expect(left.sort()).toEqual([recentUsed, recentExpired].sort());
    expect(left).not.toContain(oldUsed);
    expect(left).not.toContain(oldExpired);
  });
});

describe('the migrations', () => {
  it('run a second time on a database that has data, without error', async () => {
    for (const file of ['033_recovery_links.sql', '034_reactivation.sql']) {
      const sql = readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
      await t.pool.query(sql);
      await t.pool.query(sql);
    }
    expect(
      await countOf(
        "SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'users_inactive_disabled_check' AND conrelid = 'users'::regclass",
      ),
    ).toBe(1);
  });
});

describe('the feature off', () => {
  it('answers 404 on a recovery link, with no-store', async () => {
    const page = await fetch(`${off.issuer}/recover/anything`, { redirect: 'manual' });
    expect(page.status).toBe(404);
    expect(page.headers.get('cache-control')).toBe('no-store');
  });
});
