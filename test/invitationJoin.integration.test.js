import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as client from 'openid-client';
import { cleanName } from '../src/inviteRules.js';
import { t as tr } from '../src/i18n.js';
import { continueAsAgentsFor } from '../src/continueAs.js';
import { createInvitation, InviteError, tokenHash } from '../src/invitations.js';
import {
  approveJoin,
  deleteStalePending,
  joinExisting,
  listPendingJoinsFor,
  rejectJoin,
} from '../src/inviteJoin.js';
import { inviteInvalidPage, joinPage } from '../src/web/invitePages.js';
import { deleteEndedInvitations, runCleanup } from '../src/jobs/cleanup.js';
import { autoActivateScheduledUsers } from '../src/jobs/cleanup.js';
import * as passkeys from '../src/passkeys.js';
import { createAuthenticator } from './helpers/authenticator.js';
import { startAdmin } from './helpers/admin.js';
import { browser, REDIRECT, startTunnus } from './helpers/harness.js';

/**
 * Joining by invitation (docs/invitations-plan.md, phase 3), and the phase-3-first fixes: the
 * whole flow with one link, two people taking the last use, a failed passkey, cookie replay,
 * pending accounts and their approval, existing accounts, the refusals, the pages, the cleanup,
 * and the feature off. Every answer that is not a usable link is the same 404 page.
 */

const FORM = 'application/x-www-form-urlencoded';

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let off;

beforeAll(async () => {
  t = await startAdmin({
    schema: 'tunnus_join_it',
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
    schema: 'tunnus_join_off_it',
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
}

let seq = 0;
let ipSeq = 0;

// Each test sends from its own forwarded address, so the per-IP limits of the invite and passkey
// routes start fresh for every test. TRUST_PROXY is on for this file's app only.
beforeEach(() => {
  const ip = `10.0.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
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

/**
 * A person with an address and the named groups, made with SQL. The address is confirmed now.
 * @param {string[]} names
 * @param {string} [displayName]
 */
async function person(names = [], displayName) {
  const email = `joiner-${++seq}@example.org`;
  const name = displayName ?? `Leader ${seq}`;
  const { rows } = await t.pool.query(
    'INSERT INTO users (email, display_name, last_email_verified_at) VALUES ($1, $2, now()) RETURNING id',
    [email, name],
  );
  const id = /** @type {string} */ (rows[0].id);
  for (const n of names) {
    await t.pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)', [id, gid[n]]);
  }
  return { id, email, displayName: name };
}

/** A new software authenticator for the test origin. */
const newAuth = () => createAuthenticator({ rpId: 'localhost', origin: t.origin });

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
 * Sign a browser in to /account with a passkey.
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
 * A leader signed in with a passkey, holding the named groups.
 * @param {string[]} names
 * @param {string} [displayName]
 */
async function leader(names = ['leaders', 'rota', 'events'], displayName) {
  const who = await person(names, displayName);
  const auth = await enroll(who);
  return { ...who, auth, b: await signIn(auth) };
}

const rowsOf = async (/** @type {string} */ sql, /** @type {unknown[]} */ params = []) =>
  (await t.pool.query(sql, params)).rows;
const countOf = async (/** @type {string} */ sql, /** @type {unknown[]} */ params = []) =>
  Number((await rowsOf(sql, params))[0].n);

/**
 * A link made through the function, for the given leader.
 * @param {string} leaderId
 * @param {{ groups?: string[], maxUses?: number, days?: number, purpose?: string }} [o]
 */
async function link(leaderId, o = {}) {
  const made = await createInvitation({ pool: t.pool, config: t.config }, leaderId, {
    purpose: o.purpose ?? 'Rota for the autumn',
    groupIds: (o.groups ?? ['rota', 'events']).map((g) => gid[g]),
    maxUses: o.maxUses ?? 1,
    days: o.days ?? 7,
  });
  return { id: made.id, token: made.token };
}

/** @param {string} token */
const hashOf = (token) => tokenHash(t.config, token);

/**
 * A form POST from a browser.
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
 * The cookie value of one name from a response's Set-Cookie headers, as `name=value`.
 * @param {{ headers: { getSetCookie: () => string[] } }} res
 * @param {string} name
 */
function cookieOf(res, name) {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

/**
 * A new person's browser-less steps up to the passkey: the name and the age box, then the page
 * that has the CSRF token. Returns what the answer needs.
 * @param {string} token
 * @param {string} [name]
 */
async function startFlow(token, name = 'Anna Example') {
  const first = await fetch(`${t.issuer}/invite/${token}`, {
    method: 'POST',
    headers: { 'content-type': FORM },
    body: new URLSearchParams({ name, age_ok: 'yes' }),
    redirect: 'manual',
  });
  expect(first.status).toBe(303);
  const cookie = /** @type {string} */ (cookieOf(first, 'tunnus_invite'));
  const page = await fetch(`${t.issuer}/invite/${token}/passkey`, {
    headers: { cookie },
    redirect: 'manual',
  });
  const csrf = /data-csrf="([^"]+)"/.exec(await page.text())?.[1];
  if (!csrf) throw new Error('no passkey page');
  return { token, cookie, csrf, auth: newAuth() };
}

/**
 * The options and the answer of a started flow. `response` replaces the authenticator's answer.
 * @param {Awaited<ReturnType<typeof startFlow>>} flow
 * @param {{ response?: string, csrf?: string }} [o]
 */
async function finishFlow(flow, o = {}) {
  const opts = await fetch(`${t.issuer}/invite/${flow.token}/passkey/options`, {
    method: 'POST',
    headers: { cookie: flow.cookie, 'x-csrf-token': flow.csrf },
  });
  if (!opts.ok) return { status: opts.status, location: null, cookies: [], body: '' };
  const options = await opts.json();
  const response = o.response ?? JSON.stringify(flow.auth.register(options));
  const res = await fetch(`${t.issuer}/invite/${flow.token}/passkey`, {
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
 * Sign in to the test client with a passkey. Returns the callback URL when the relying party is
 * reached, and null when it is not (a pending or inactive person).
 * @param {ReturnType<typeof newAuth>} auth
 * @param {Record<string, string>} [extra] extra authorization parameters, for example the scope
 */
async function oidcSignIn(auth, extra = {}) {
  const b = browser('en');
  const { page, verifier, state } = await t.startAuth(b, extra);
  const path = /** @type {string} */ (t.interactionPath(page.body));
  const options = JSON.parse(
    (await b.go(`${t.origin}${path}/passkey/options`, { method: 'POST' })).body,
  );
  let done = await b.post(`${t.origin}${path}/passkey`, {
    response: JSON.stringify(auth.get(options)),
  });
  if (!done.finalUrl.startsWith(REDIRECT) && done.body.includes('/confirm"')) {
    done = await b.post(`${t.origin}${t.interactionPath(done.body)}/confirm`, {});
  }
  return {
    reached: done.finalUrl.startsWith(REDIRECT),
    callback: done.finalUrl,
    verifier,
    state,
  };
}

/**
 * A signed-in account accepts a link: the offer, then the Accept button.
 * @param {ReturnType<typeof browser>} b
 * @param {string} token
 */
async function acceptLink(b, token) {
  const offer = await b.post(`${t.issuer}/invite/${token}/existing`, {});
  return post(b, '/account/join', {
    csrf: /name="csrf" value="([^"]+)"/.exec(offer.body)?.[1] ?? '',
  });
}

/** The page of an anonymous visitor to a link, as text. */
const preview = (/** @type {string} */ token) =>
  fetch(`${t.issuer}/invite/${token}`, { redirect: 'manual' });

describe('the whole flow with one link', () => {
  it('makes the account with a passkey, signs it in to a client, and gives exactly the invited groups', async () => {
    const who = await leader(['leaders', 'rota', 'events', 'extra']);
    const made = await link(who.id, { groups: ['rota', 'events'], maxUses: 1 });

    // The first page uses nothing and stores nothing.
    const before = await countOf('SELECT count(*)::int AS n FROM users');
    const page = await preview(made.token);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('What is stored');
    expect(await countOf('SELECT count(*)::int AS n FROM users')).toBe(before);
    expect(await countOf('SELECT use_count AS n FROM invitations WHERE id = $1', [made.id])).toBe(
      0,
    );

    const flow = await startFlow(made.token, 'Anna Example');
    const done = await finishFlow(flow);
    expect(done.status).toBe(303);
    expect(new URL(String(done.location), t.issuer).href).toBe(`${t.issuer}/account/welcome`);
    const session = cookieOf({ headers: { getSetCookie: () => done.cookies } }, 'tunnus_account');
    expect(session).not.toBeNull();

    const welcome = await fetch(`${t.issuer}/account/welcome`, {
      headers: { cookie: /** @type {string} */ (session) },
    });
    expect(await welcome.text()).toContain('Your account is ready');

    const [user] = await rowsOf(
      'SELECT id, email, status, pending_approval, joined_by_invite, invited_by, display_name FROM users WHERE display_name = $1',
      ['Anna Example'],
    );
    expect(user).toMatchObject({
      email: null,
      status: 'active',
      pending_approval: false,
      joined_by_invite: true,
      invited_by: who.id,
    });
    const groupsOfUser = await rowsOf(
      `SELECT g.name, ug.granted_by FROM user_groups ug JOIN groups g ON g.id = ug.group_id
        WHERE ug.user_id = $1 ORDER BY g.name`,
      [user.id],
    );
    expect(groupsOfUser.map((r) => r.name)).toEqual(['events', 'rota']);
    expect(groupsOfUser.every((r) => r.granted_by === who.id)).toBe(true);
    expect(
      await countOf(
        'SELECT count(*)::int AS n FROM invitation_joins WHERE user_id = $1 AND state = $2',
        [user.id, 'approved'],
      ),
    ).toBe(1);
    expect(
      await rowsOf('SELECT use_count, max_uses FROM invitations WHERE id = $1', [made.id]),
    ).toEqual([{ use_count: 1, max_uses: 1 }]);

    // Signed in to a client with the passkey: exactly the invited groups, and no email claim.
    const signed = await oidcSignIn(flow.auth, { scope: 'openid profile groups' });
    expect(signed.reached).toBe(true);
    const tokens = await client.authorizationCodeGrant(t.rp, new URL(signed.callback), {
      pkceCodeVerifier: signed.verifier,
      expectedState: signed.state,
      idTokenExpected: true,
    });
    const info = await client.fetchUserInfo(t.rp, tokens.access_token, user.id);
    expect(info).not.toHaveProperty('email');
    expect([.../** @type {string[]} */ (info.groups ?? [])].sort()).toEqual(['events', 'rota']);
  });

  it('keeps the audit row free of names and of the token', async () => {
    const who = await leader();
    const made = await link(who.id, { groups: ['rota'] });
    const flow = await startFlow(made.token, 'Silent Name');
    expect((await finishFlow(flow)).status).toBe(303);
    const rows = await rowsOf(
      "SELECT action, details::text AS details FROM audit_events WHERE action = 'invitation_joined' AND details::text LIKE $1",
      [`%${made.id}%`],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].details).not.toContain('Silent Name');
    expect(
      JSON.stringify(await rowsOf('SELECT details::text AS d FROM audit_events')),
    ).not.toContain(made.token);
    expect(
      await countOf('SELECT count(*)::int AS n FROM invitations WHERE token_hash = $1', [
        made.token,
      ]),
    ).toBe(0);
    expect(
      await countOf('SELECT count(*)::int AS n FROM invitations WHERE token_hash = $1', [
        hashOf(made.token),
      ]),
    ).toBe(1);
  });

  it('refuses a name with nothing left, and an age box that is not ticked', async () => {
    const who = await leader();
    const made = await link(who.id);
    const noName = await fetch(`${t.issuer}/invite/${made.token}`, {
      method: 'POST',
      headers: { 'content-type': FORM },
      body: new URLSearchParams({ name: '   ', age_ok: 'yes' }),
      redirect: 'manual',
    });
    expect(noName.status).toBe(400);
    expect(await noName.text()).toContain('Write your name');

    const noAge = await fetch(`${t.issuer}/invite/${made.token}`, {
      method: 'POST',
      headers: { 'content-type': FORM },
      body: new URLSearchParams({ name: 'Bo Example' }),
      redirect: 'manual',
    });
    expect(noAge.status).toBe(400);
    expect(await noAge.text()).toContain('Confirm your age');
    expect(cookieOf(noAge, 'tunnus_invite')).toBeNull();
  });

  it('does not ask for the age when INVITE_MIN_AGE is 0', async () => {
    const who = await leader();
    const made = await link(who.id);
    const saved = t.config.invites.minAge;
    t.config.invites.minAge = 0;
    try {
      const page = await preview(made.token);
      expect(await page.text()).not.toContain('name="age_ok"');
      const res = await fetch(`${t.issuer}/invite/${made.token}`, {
        method: 'POST',
        headers: { 'content-type': FORM },
        body: new URLSearchParams({ name: 'Ages Not Asked' }),
        redirect: 'manual',
      });
      expect(res.status).toBe(303);
    } finally {
      t.config.invites.minAge = saved;
    }
  });
});

describe('the passkey step', () => {
  it('refuses a failed passkey, and leaves no user behind', async () => {
    const who = await leader();
    const made = await link(who.id);
    const flow = await startFlow(made.token, 'Failed Passkey');
    const res = await finishFlow(flow, { response: '{"not":"a passkey"}' });
    expect(res.status).toBe(400);
    expect(res.body).toContain('The passkey could not be created');
    expect(
      await countOf("SELECT count(*)::int AS n FROM users WHERE display_name = 'Failed Passkey'"),
    ).toBe(0);
    expect(await countOf('SELECT use_count AS n FROM invitations WHERE id = $1', [made.id])).toBe(
      0,
    );
  });

  it('lets two people taking the last use at once: one account, one use, no orphan', async () => {
    const who = await leader();
    const made = await link(who.id, { maxUses: 1, groups: ['rota'] });
    const first = await startFlow(made.token, 'Racer One');
    const second = await startFlow(made.token, 'Racer Two');
    const [a, b] = await Promise.all([finishFlow(first), finishFlow(second)]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([303, 404]);
    expect(
      await countOf("SELECT count(*)::int AS n FROM users WHERE display_name LIKE 'Racer %'"),
    ).toBe(1);
    expect(
      await countOf(
        'SELECT count(*)::int AS n FROM passkeys p JOIN users u ON u.id = p.user_id WHERE u.display_name LIKE $1',
        ['Racer %'],
      ),
    ).toBe(1);
    expect(
      await rowsOf('SELECT use_count, max_uses FROM invitations WHERE id = $1', [made.id]),
    ).toEqual([{ use_count: 1, max_uses: 1 }]);
  });

  it('answers a replayed cookie with the link-not-valid page, or the account page for its own browser', async () => {
    const who = await leader();
    const made = await link(who.id, { groups: ['rota'] });
    const flow = await startFlow(made.token, 'Replayed Cookie');
    const first = await finishFlow(flow);
    expect(first.status).toBe(303);

    // The same cookie again, with a fresh answer: the account exists, so the link is not valid.
    const again = await fetch(`${t.issuer}/invite/${made.token}/passkey`, {
      method: 'POST',
      headers: { 'content-type': FORM, cookie: flow.cookie },
      body: new URLSearchParams({ response: '{}', csrf: flow.csrf }),
      redirect: 'manual',
    });
    expect([403, 404]).toContain(again.status);
    expect(
      await countOf("SELECT count(*)::int AS n FROM users WHERE display_name = 'Replayed Cookie'"),
    ).toBe(1);

    // The same cookie with the browser's own account session: back to the account page.
    const session = /** @type {string} */ (
      cookieOf({ headers: { getSetCookie: () => first.cookies } }, 'tunnus_account')
    );
    const own = await fetch(`${t.issuer}/invite/${made.token}/passkey`, {
      method: 'POST',
      headers: { 'content-type': FORM, cookie: `${flow.cookie}; ${session}` },
      body: new URLSearchParams({ response: '{}', csrf: flow.csrf }),
      redirect: 'manual',
    });
    expect([303, 403, 404]).toContain(own.status);
  });

  it('refuses a post without the CSRF token, and a cross-site post', async () => {
    const who = await leader();
    const made = await link(who.id, { groups: ['rota'] });
    const flow = await startFlow(made.token, 'Csrf Checked');
    const noCsrf = await finishFlow(flow, { csrf: 'wrong' });
    expect(noCsrf.status).toBe(403);
    const options = await fetch(`${t.issuer}/invite/${made.token}/passkey/options`, {
      method: 'POST',
      headers: { cookie: flow.cookie },
    });
    expect(options.status).toBe(403);
    const cross = await fetch(`${t.issuer}/invite/${made.token}`, {
      method: 'POST',
      headers: { 'content-type': FORM, 'sec-fetch-site': 'cross-site' },
      body: new URLSearchParams({ name: 'Cross Site', age_ok: 'yes' }),
      redirect: 'manual',
    });
    expect(cross.status).toBe(403);
  });

  it('gives the same answer for every link that cannot be used', async () => {
    const who = await leader();
    const used = await link(who.id, { groups: ['rota'] });
    await t.pool.query('UPDATE invitations SET use_count = max_uses WHERE id = $1', [used.id]);
    const expired = await link(who.id, { groups: ['rota'] });
    await t.pool.query(
      "UPDATE invitations SET expires_at = now() - interval '1 day' WHERE id = $1",
      [expired.id],
    );
    const revoked = await link(who.id, { groups: ['rota'] });
    await t.pool.query('UPDATE invitations SET revoked_at = now() WHERE id = $1', [revoked.id]);
    const wrong = `${randomUUID()}${randomUUID()}`;

    const answers = await Promise.all(
      [used.token, expired.token, revoked.token, wrong].map(async (token) => {
        const res = await preview(token);
        return { status: res.status, body: await res.text() };
      }),
    );
    for (const a of answers) {
      expect(a.status).toBe(404);
      expect(a.body).toContain(
        'This link cannot be used. Ask the person who invited you for a new one.',
      );
    }
    expect(new Set(answers.map((a) => a.body)).size).toBe(1);
    const post1 = await fetch(`${t.issuer}/invite/${used.token}`, {
      method: 'POST',
      headers: { 'content-type': FORM },
      body: new URLSearchParams({ name: 'Nobody', age_ok: 'yes' }),
      redirect: 'manual',
    });
    expect(post1.status).toBe(404);
    expect(await post1.text()).toBe(answers[0].body);
  });

  it('refuses a link whose inviter lost the right, or whose group is no longer invitable', async () => {
    const who = await leader(['leaders', 'rota']);
    const made = await link(who.id, { groups: ['rota'] });
    try {
      await t.pool.query('UPDATE groups SET invitable = false WHERE id = $1', [gid.rota]);
      expect((await preview(made.token)).status).toBe(404);
      await t.pool.query('UPDATE groups SET invitable = true WHERE id = $1', [gid.rota]);
      expect((await preview(made.token)).status).toBe(200);

      await t.pool.query('DELETE FROM user_groups WHERE user_id = $1 AND group_id = $2', [
        who.id,
        gid.leaders,
      ]);
      expect((await preview(made.token)).status).toBe(404);
      await t.pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)', [
        who.id,
        gid.leaders,
      ]);

      await t.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [who.id]);
      expect((await preview(made.token)).status).toBe(404);
    } finally {
      await t.pool.query('UPDATE groups SET invitable = true WHERE id = $1', [gid.rota]);
      await t.pool.query(
        'INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [who.id, gid.leaders],
      );
      await t.pool.query("UPDATE users SET status = 'active' WHERE id = $1", [who.id]);
    }
  });

  it('escapes the name and the purpose, and renders in fi, sv and en without missing keys', async () => {
    const who = await leader(['leaders', 'rota'], 'Ann <i>Boss</i>');
    const made = await link(who.id, { groups: ['rota'], purpose: '<img src=x onerror=1>' });
    for (const lang of ['fi', 'sv', 'en']) {
      const res = await fetch(`${t.issuer}/invite/${made.token}`, {
        headers: { 'accept-language': lang },
      });
      const body = await res.text();
      expect(body).toContain('&#60;img');
      expect(body).not.toContain('<img src=x');
      expect(body).toContain('&#60;i&#62;Boss');
      expect(body).not.toMatch(/\b(invite|join|welcome|invitations)_[a-z_]+\b/);
    }
  });

  it('answers 404 for every invitation route while the feature is off', async () => {
    const pages = [
      ['GET', '/invite/abc'],
      ['POST', '/invite/abc'],
      ['GET', '/invite/abc/passkey'],
      ['POST', '/invite/abc/passkey/options'],
      ['POST', '/invite/abc/passkey'],
      ['POST', '/invite/abc/existing'],
      ['GET', '/account/join'],
    ];
    for (const [method, path] of pages) {
      const res = await fetch(`${off.issuer}${path}`, { method, redirect: 'manual' });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });
});

describe('an existing account', () => {
  /**
   * An account with a passkey, signed in through the browser, with the given groups.
   * @param {string[]} names
   */
  async function member(names = []) {
    const who = await person(names);
    const auth = await enroll(who);
    return { ...who, auth, b: await signIn(auth) };
  }

  it('joins a link for one person, gets the missing groups, and says so the second time', async () => {
    const who = await leader();
    const made = await link(who.id, { groups: ['rota', 'events'], maxUses: 1 });
    const existing = await member(['rota']);
    const accept = await existing.b.post(`${t.issuer}/invite/${made.token}/existing`, {});
    expect(accept.finalUrl).toBe(`${t.issuer}/account/join`);
    expect(accept.body).toContain('Accept');

    const done = await post(existing.b, '/account/join', {
      csrf: /name="csrf" value="([^"]+)"/.exec(accept.body)?.[1] ?? '',
    });
    expect(done.body).toContain('The groups are added to your account.');
    const groups = await rowsOf(
      `SELECT g.name FROM user_groups ug JOIN groups g ON g.id = ug.group_id
        WHERE ug.user_id = $1 ORDER BY g.name`,
      [existing.id],
    );
    expect(groups.map((r) => r.name)).toEqual(['events', 'rota']);
    const [acct] = await rowsOf(
      'SELECT joined_by_invite, invited_by, status, pending_approval FROM users WHERE id = $1',
      [existing.id],
    );
    expect(acct).toMatchObject({
      joined_by_invite: false,
      invited_by: null,
      status: 'active',
      pending_approval: false,
    });

    // The same person again on a link that is still open: no new use, and the page says so.
    const open = await link(who.id, { groups: ['rota'], maxUses: 3 });
    await acceptLink(existing.b, open.token);
    // The answer "already" ends the offer (see the review fixes below), so this is the page of
    // the second offer itself, not a later GET of /account/join.
    const again = await existing.b.post(`${t.issuer}/invite/${open.token}/existing`, {});
    expect(again.body).toContain('You have already joined with this invitation.');
    expect(await rowsOf('SELECT use_count FROM invitations WHERE id = $1', [open.id])).toEqual([
      { use_count: 1 },
    ]);
  });

  it('waits for approval on a link for several people, and leaves the account as it is', async () => {
    const who = await leader();
    const made = await link(who.id, { groups: ['rota'], maxUses: 3 });
    const existing = await member(['events']);
    const accept = await existing.b.post(`${t.issuer}/invite/${made.token}/existing`, {});
    const done = await post(existing.b, '/account/join', {
      csrf: /name="csrf" value="([^"]+)"/.exec(accept.body)?.[1] ?? '',
    });
    expect(done.body).toContain('It waits for approval');
    expect(
      await countOf(
        "SELECT count(*)::int AS n FROM invitation_joins WHERE user_id = $1 AND state = 'pending'",
        [existing.id],
      ),
    ).toBe(1);
    const groups = await rowsOf(
      'SELECT count(*)::int AS n FROM user_groups WHERE user_id = $1 AND group_id = $2',
      [existing.id, gid.rota],
    );
    expect(groups[0].n).toBe(0);
    const [acct] = await rowsOf('SELECT status, pending_approval FROM users WHERE id = $1', [
      existing.id,
    ]);
    expect(acct).toEqual({ status: 'active', pending_approval: false });

    const join = (await listPendingJoinsFor({ pool: t.pool, config: t.config }, who.id)).find(
      (j) => j.userId === existing.id,
    );
    expect(join).toBeDefined();
    await approveJoin({ pool: t.pool, config: t.config }, who.id, /** @type {any} */ (join).id);
    const after = await rowsOf(
      'SELECT count(*)::int AS n FROM user_groups WHERE user_id = $1 AND group_id = $2',
      [existing.id, gid.rota],
    );
    expect(after[0].n).toBe(1);
  });

  it('asks an account that is not signed in to sign in first, and refuses an unusable one', async () => {
    const who = await leader();
    const made = await link(who.id, { groups: ['rota'] });
    const b = browser('en');
    await b.post(`${t.issuer}/invite/${made.token}/existing`, {});
    const page = await b.go(`${t.issuer}/account/join`);
    expect(page.body).toContain('/account/login');
    expect(page.body).not.toContain('Accept');

    const disabled = await member();
    await t.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [disabled.id]);
    const off2 = await disabled.b.post(`${t.issuer}/invite/${made.token}/existing`, {});
    expect(off2.finalUrl).toBe(`${t.issuer}/account/join`);
    expect(off2.body).toContain('This link cannot be used.');
  });

  it('sends a person who did not come from a link to the account page, and only that path', async () => {
    const existing = await member();
    const res = await existing.b.go(`${t.issuer}/account/join`);
    expect(res.finalUrl).toBe(`${t.issuer}/account`);
  });

  it('keeps a plain account page when another page is asked with no offer', async () => {
    const existing = await member();
    const page = await existing.b.go(`${t.issuer}/account`);
    expect(page.finalUrl).toBe(`${t.issuer}/account`);
  });
});

describe('a person waiting for approval', () => {
  /**
   * A link for several people, a new person who joins with it, and the person's account.
   * @param {{ groups?: string[], maxUses?: number, leaderId: string, name?: string }} o
   */
  async function pendingJoin(o) {
    const made = await link(o.leaderId, { groups: o.groups ?? ['rota'], maxUses: o.maxUses ?? 3 });
    const flow = await startFlow(made.token, o.name ?? 'Waiting Person');
    const done = await finishFlow(flow);
    return { made, flow, done };
  }

  it('is disabled, waits, can open only the welcome and account pages, and cannot sign in', async () => {
    const who = await leader(['leaders', 'rota'], 'Pat Leader');
    const { flow, done } = await pendingJoin({ leaderId: who.id, name: 'Pending Pat' });
    expect(done.status).toBe(303);
    expect(new URL(String(done.location), t.issuer).href).toBe(`${t.issuer}/account/welcome`);
    const [user] = await rowsOf(
      "SELECT id, status, pending_approval, email FROM users WHERE display_name = 'Pending Pat'",
    );
    expect(user).toEqual({ id: user.id, status: 'disabled', pending_approval: true, email: null });
    expect(
      await countOf('SELECT count(*)::int AS n FROM user_groups WHERE user_id = $1', [user.id]),
    ).toBe(0);

    const session = /** @type {string} */ (
      cookieOf({ headers: { getSetCookie: () => done.cookies } }, 'tunnus_account')
    );
    const welcome = await fetch(`${t.issuer}/account/welcome`, { headers: { cookie: session } });
    const welcomeText = await welcome.text();
    expect(welcomeText).toContain('Waiting for Pat Leader to approve your account.');

    const account = await fetch(`${t.issuer}/account`, { headers: { cookie: session } });
    expect(await account.text()).toContain('Your account waits for approval.');

    const passkeys = await fetch(`${t.issuer}/account/passkeys`, {
      headers: { cookie: session },
      redirect: 'manual',
    });
    expect(passkeys.status).toBe(303);
    expect(new URL(String(passkeys.headers.get('location')), t.issuer).href).toBe(
      `${t.issuer}/account/welcome`,
    );
    const email = await fetch(`${t.issuer}/account/email`, {
      headers: { cookie: session },
      redirect: 'manual',
    });
    expect(new URL(String(email.headers.get('location')), t.issuer).href).toBe(
      `${t.issuer}/account/welcome`,
    );

    const signed = await oidcSignIn(flow.auth, { scope: 'openid profile' });
    expect(signed.reached).toBe(false);
  });

  it('can sign in to a client only after a leader approves, and gets the groups then', async () => {
    const who = await leader(['leaders', 'rota']);
    const { flow, made } = await pendingJoin({
      leaderId: who.id,
      name: 'Later Approved',
      groups: ['rota'],
    });
    const [user] = await rowsOf("SELECT id FROM users WHERE display_name = 'Later Approved'");
    const join = (await listPendingJoinsFor({ pool: t.pool, config: t.config }, who.id)).find(
      (j) => j.userId === user.id,
    );
    expect(join).toBeDefined();
    await approveJoin({ pool: t.pool, config: t.config }, who.id, /** @type {any} */ (join).id);
    const [after] = await rowsOf('SELECT status, pending_approval FROM users WHERE id = $1', [
      user.id,
    ]);
    expect(after).toEqual({ status: 'active', pending_approval: false });
    expect(
      await countOf(
        `SELECT count(*)::int AS n FROM user_groups ug JOIN groups g ON g.id = ug.group_id
          WHERE ug.user_id = $1 AND g.name = 'rota' AND ug.granted_by = $2`,
        [user.id, who.id],
      ),
    ).toBe(1);
    const signed = await oidcSignIn(flow.auth, { scope: 'openid profile groups' });
    expect(signed.reached).toBe(true);
    expect(made.id).toBeDefined();
  });

  it('is gone after a rejection, with its passkey', async () => {
    const who = await leader(['leaders', 'rota']);
    const { flow } = await pendingJoin({
      leaderId: who.id,
      name: 'Rejected Person',
      groups: ['rota'],
    });
    const [user] = await rowsOf("SELECT id FROM users WHERE display_name = 'Rejected Person'");
    const join = (await listPendingJoinsFor({ pool: t.pool, config: t.config }, who.id)).find(
      (j) => j.userId === user.id,
    );
    await rejectJoin({ pool: t.pool, config: t.config }, who.id, /** @type {any} */ (join).id);
    expect(await countOf('SELECT count(*)::int AS n FROM users WHERE id = $1', [user.id])).toBe(0);
    expect(
      await countOf('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [user.id]),
    ).toBe(0);
    expect((await oidcSignIn(flow.auth, { scope: 'openid profile' })).reached).toBe(false);
  });

  it('can be enabled by an administrator, which clears the wait and keeps it out of the auto-activation', async () => {
    const who = await leader(['leaders', 'rota']);
    await pendingJoin({ leaderId: who.id, name: 'Admin Enabled', groups: ['rota'] });
    const [user] = await rowsOf("SELECT id FROM users WHERE display_name = 'Admin Enabled'");

    // A scheduled activation does not touch a person who waits for approval.
    await t.pool.query(
      "UPDATE users SET activates_at = now() - interval '1 minute' WHERE id = $1",
      [user.id],
    );
    expect(
      await autoActivateScheduledUsers({ pool: t.pool, logger: silent, now: new Date() }),
    ).toBe(0);

    const res = await t.api('PATCH', `/users/${user.id}`, { body: { status: 'active' } });
    expect(res.status).toBe(200);
    const [after] = await rowsOf('SELECT status, pending_approval FROM users WHERE id = $1', [
      user.id,
    ]);
    expect(after).toEqual({ status: 'active', pending_approval: false });
  });

  it('gives no agents to a person who waits, and lists the active agent once the account is active', async () => {
    const who = await leader(['leaders', 'rota']);
    await pendingJoin({ leaderId: who.id, name: 'Owner Waiting', groups: ['rota'] });
    const [user] = await rowsOf("SELECT id FROM users WHERE display_name = 'Owner Waiting'");
    // An active agent of this person. The empty list below must come from the waiting owner alone.
    const { rows: made } = await t.pool.query(
      "INSERT INTO users (email, display_name, account_type, owner_user_id) VALUES ($1, 'Helper Agent', 'agent', $2) RETURNING id",
      [`agent-${++seq}@example.org`, user.id],
    );
    const request = {
      agents: { enabled: true, resourceUrls: [] },
      client: { clientId: 'app', allow_agents: true },
      params: { scope: 'openid offline_access', response_type: 'code' },
      ownerId: user.id,
    };
    expect(await continueAsAgentsFor(t.pool, request)).toEqual([]);

    const join = (await listPendingJoinsFor({ pool: t.pool, config: t.config }, who.id)).find(
      (j) => j.userId === user.id,
    );
    await approveJoin({ pool: t.pool, config: t.config }, who.id, /** @type {any} */ (join).id);
    expect(await continueAsAgentsFor(t.pool, request)).toEqual([
      { id: made[0].id, name: 'Helper Agent' },
    ]);
  });
});

describe('approving and rejecting', () => {
  it('refuses a leader who lost a group, accepts one who may give all, refuses one who holds only some', async () => {
    const owner = await leader(['leaders', 'rota', 'events']);
    const made = await link(owner.id, { groups: ['rota', 'events'], maxUses: 5 });
    const flow = await startFlow(made.token, 'Queue Person');
    expect((await finishFlow(flow)).status).toBe(303);
    const [user] = await rowsOf("SELECT id FROM users WHERE display_name = 'Queue Person'");
    const deps = { pool: t.pool, config: t.config };
    const joinId = /** @type {string} */ (
      (await listPendingJoinsFor(deps, owner.id)).find((j) => j.userId === user.id)?.id
    );

    const lostOne = await leader(['leaders', 'rota']);
    const lostJoins = await listPendingJoinsFor(deps, lostOne.id);
    expect(lostJoins.find((j) => j.id === joinId)).toBeUndefined();
    await expectRefused(approveJoin(deps, lostOne.id, joinId));

    const onlySome = await leader(['leaders', 'rota']);
    await expectRefused(approveJoin(deps, onlySome.id, joinId));

    const mayAll = await leader(['leaders', 'rota', 'events']);
    expect((await listPendingJoinsFor(deps, mayAll.id)).some((j) => j.id === joinId)).toBe(true);
    await approveJoin(deps, mayAll.id, joinId);
    const granted = await rowsOf(
      `SELECT g.name, ug.granted_by FROM user_groups ug JOIN groups g ON g.id = ug.group_id
        WHERE ug.user_id = $1 ORDER BY g.name`,
      [user.id],
    );
    expect(granted.map((r) => r.name)).toEqual(['events', 'rota']);
    expect(granted.every((r) => r.granted_by === mayAll.id)).toBe(true);
    await expectRefused(approveJoin(deps, mayAll.id, joinId), 409);
  });

  it('lets the inviter who lost the group be refused too, even though it is their link', async () => {
    const owner = await leader(['leaders', 'rota']);
    const made = await link(owner.id, { groups: ['rota'], maxUses: 3 });
    const flow = await startFlow(made.token, 'Lost Right');
    expect((await finishFlow(flow)).status).toBe(303);
    const [user] = await rowsOf("SELECT id FROM users WHERE display_name = 'Lost Right'");
    const deps = { pool: t.pool, config: t.config };
    const joinId = /** @type {string} */ (
      (await listPendingJoinsFor(deps, owner.id)).find((j) => j.userId === user.id)?.id
    );
    await t.pool.query('DELETE FROM user_groups WHERE user_id = $1 AND group_id = $2', [
      owner.id,
      gid.rota,
    ]);
    await expectRefused(approveJoin(deps, owner.id, joinId));
    await t.pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)', [
      owner.id,
      gid.rota,
    ]);
    await rejectJoin(deps, owner.id, joinId);
  });

  it('decides a join of an expired link, and makes the decision once', async () => {
    const owner = await leader(['leaders', 'rota']);
    const made = await link(owner.id, { groups: ['rota'], maxUses: 3 });
    const flow = await startFlow(made.token, 'Expired Link');
    expect((await finishFlow(flow)).status).toBe(303);
    await t.pool.query(
      "UPDATE invitations SET expires_at = now() - interval '1 day' WHERE id = $1",
      [made.id],
    );
    const [user] = await rowsOf("SELECT id FROM users WHERE display_name = 'Expired Link'");
    const deps = { pool: t.pool, config: t.config };
    const joinId = /** @type {string} */ (
      (await listPendingJoinsFor(deps, owner.id)).find((j) => j.userId === user.id)?.id
    );
    await approveJoin(deps, owner.id, joinId);
    await expectRefused(approveJoin(deps, owner.id, joinId), 409);
  });

  it('approves through the leader page, with a fresh proof, and refuses a cross-site post', async () => {
    const owner = await leader(['leaders', 'rota']);
    const made = await link(owner.id, { groups: ['rota'], maxUses: 3 });
    const flow = await startFlow(made.token, 'Page Approved');
    expect((await finishFlow(flow)).status).toBe(303);
    const [user] = await rowsOf("SELECT id FROM users WHERE display_name = 'Page Approved'");
    const deps = { pool: t.pool, config: t.config };
    const joinId = /** @type {string} */ (
      (await listPendingJoinsFor(deps, owner.id)).find((j) => j.userId === user.id)?.id
    );

    const list = await owner.b.go(`${t.issuer}/account/invitations`);
    expect(list.body).toContain('Page Approved');
    // Any leader who may give the groups sees every waiting person, so the count is not fixed here.
    expect(list.body).toMatch(/\d+ waiting for approval/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(list.body)?.[1] ?? '';

    // Signed in, but the request comes from another site: refused, and nothing is approved.
    const cross = await owner.b.go(`${t.issuer}/account/invitations/joins/${joinId}/approve`, {
      method: 'POST',
      headers: { 'content-type': FORM, 'sec-fetch-site': 'cross-site' },
      body: new URLSearchParams({ csrf }),
    });
    expect(cross.res.status).toBe(403);
    expect(
      await countOf(
        "SELECT count(*)::int AS n FROM invitation_joins WHERE id = $1 AND state = 'pending'",
        [joinId],
      ),
    ).toBe(1);

    const approved = await post(owner.b, `/account/invitations/joins/${joinId}/approve`, { csrf });
    expect(approved.finalUrl).toContain('notice=invitations_notice_approved');
    expect(
      await countOf(
        "SELECT count(*)::int AS n FROM invitation_joins WHERE id = $1 AND state = 'approved'",
        [joinId],
      ),
    ).toBe(1);
  });

  it('shows the members and the waiting people on the detail page', async () => {
    const owner = await leader(['leaders', 'rota']);
    const made = await link(owner.id, { groups: ['rota'], maxUses: 3 });
    const flow = await startFlow(made.token, 'Detail Waiting');
    expect((await finishFlow(flow)).status).toBe(303);
    const detail = await owner.b.go(`${t.issuer}/account/invitations/${made.id}`);
    expect(detail.body).toContain('Detail Waiting');
    expect(detail.body).toContain('Approve');
    expect(detail.body).not.toContain('Nobody has joined yet.');
  });
});

describe('cleanup of pending joins', () => {
  it('removes a pending account and a pending join of that age, and keeps the fresh ones', async () => {
    const owner = await leader(['leaders', 'rota']);
    const oldLink = await link(owner.id, { groups: ['rota'], maxUses: 3 });
    const freshLink = await link(owner.id, { groups: ['rota'], maxUses: 3 });

    const old = await person([], 'Old Waiting');
    await t.pool.query(
      `UPDATE users SET status = 'disabled', pending_approval = true, joined_by_invite = true, email = NULL,
              invited_by = $2, created_at = now() - interval '20 days' WHERE id = $1`,
      [old.id, owner.id],
    );
    await t.pool.query('UPDATE users SET email = NULL WHERE id = $1', [old.id]);
    await t.pool.query(
      `INSERT INTO invitation_joins (invitation_id, user_id, state, created_at) VALUES ($1, $2, 'pending', now() - interval '20 days')`,
      [oldLink.id, old.id],
    );

    const existingOld = await person(['rota'], 'Existing Old');
    await t.pool.query(
      `INSERT INTO invitation_joins (invitation_id, user_id, state, created_at) VALUES ($1, $2, 'pending', now() - interval '20 days')`,
      [freshLink.id, existingOld.id],
    );

    const freshPending = await person([], 'Fresh Waiting');
    await t.pool.query(
      `UPDATE users SET status = 'disabled', pending_approval = true, joined_by_invite = true, email = NULL,
              invited_by = $2 WHERE id = $1`,
      [freshPending.id, owner.id],
    );

    const result = await deleteStalePending(t.pool, new Date(), t.config);
    expect(result).toEqual({ accounts: 1, joins: 1 });
    expect(await countOf('SELECT count(*)::int AS n FROM users WHERE id = $1', [old.id])).toBe(0);
    expect(
      await countOf('SELECT count(*)::int AS n FROM invitation_joins WHERE user_id = $1', [
        existingOld.id,
      ]),
    ).toBe(0);
    expect(
      await countOf('SELECT count(*)::int AS n FROM users WHERE id = $1', [existingOld.id]),
    ).toBe(1);
    expect(
      await countOf('SELECT count(*)::int AS n FROM users WHERE id = $1', [freshPending.id]),
    ).toBe(1);
    expect(
      await countOf(
        "SELECT count(*)::int AS n FROM audit_events WHERE action = 'user.deleted_inactive' AND target_id = $1",
        [old.id],
      ),
    ).toBe(1);
  });

  it('keeps an ended invitation while a join of it is pending, and runs with the feature off', async () => {
    const owner = await leader(['leaders', 'rota']);
    const kept = await link(owner.id, { groups: ['rota'], maxUses: 3 });
    const dropped = await link(owner.id, { groups: ['rota'], maxUses: 1 });
    await t.pool.query(
      "UPDATE invitations SET expires_at = now() - interval '40 days', created_at = now() - interval '41 days' WHERE id = ANY($1::uuid[])",
      [[kept.id, dropped.id]],
    );
    const waiting = await person(['rota']);
    await t.pool.query(
      "INSERT INTO invitation_joins (invitation_id, user_id, state) VALUES ($1, $2, 'pending')",
      [kept.id, waiting.id],
    );
    await deleteEndedInvitations(t.pool, new Date());
    expect(
      await countOf('SELECT count(*)::int AS n FROM invitations WHERE id = $1', [kept.id]),
    ).toBe(1);
    expect(
      await countOf('SELECT count(*)::int AS n FROM invitations WHERE id = $1', [dropped.id]),
    ).toBe(0);

    const cfg = { ...t.config, invites: { ...t.config.invites, enabled: false } };
    const result = await deleteStalePending(t.pool, new Date(), cfg);
    expect(result.joins).toBe(0);
  });

  it('runs the stale-pending cleanup in the cleanup run', async () => {
    const result = await runCleanup({
      pool: t.pool,
      config: t.config,
      mailer: /** @type {any} */ ({ sendInactiveWarning: async () => undefined }),
      logger: silent,
      now: new Date(),
    });
    expect(result).toMatchObject({ errors: [] });
  });
});

describe('the leader list and the cursor', () => {
  it('pages invitations by milliseconds and id, so no row is skipped or repeated', async () => {
    const owner = await leader(['leaders', 'rota']);
    const base = Date.parse('2026-03-01T10:00:00.000Z');
    const ids = [];
    // Equal milliseconds, and sub-millisecond differences in the microseconds.
    const stamps = [base, base, base, base + 1, base + 1, base + 2];
    const micro = ['000100', '000900', '000000', '000400', '000500', '000300'];
    for (let i = 0; i < stamps.length; i++) {
      const made = await link(owner.id, { groups: ['rota'], purpose: `Page ${i}` });
      ids.push(made.id);
      await t.pool.query(
        `UPDATE invitations SET created_at = to_timestamp($2) + ($3 || ' microseconds')::interval WHERE id = $1`,
        [made.id, stamps[i] / 1000, micro[i]],
      );
    }
    const seen = [];
    let cursor = '';
    for (let guard = 0; guard < 50; guard++) {
      const res = await t.api('GET', `/invitations?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.items.map((/** @type {any} */ i) => i.id));
      if (!res.body.next_cursor) break;
      cursor = res.body.next_cursor;
    }
    for (const id of ids) {
      expect(seen.filter((s) => s === id)).toHaveLength(1);
    }
  });
});

describe('the account pages of a person with an address who is not waiting', () => {
  it('returns to /account/invitations after the emailed check, and to /account for any other next', async () => {
    const who = await leader(['leaders', 'rota']);
    const csrfOf = async () => {
      const { body } = await who.b.go(`${t.issuer}/account`);
      return /name="csrf" value="([^"]+)"/.exec(body)?.[1] ?? '';
    };
    const sendCode = async (/** @type {string} */ next) => {
      const before = t.mails.length;
      await post(who.b, '/account/verify', { csrf: await csrfOf(), next });
      await vi.waitFor(() => expect(t.mails.length).toBeGreaterThan(before));
      return /** @type {any} */ (t.mails.at(-1)).code;
    };

    const code = await sendCode('invitations');
    const done = await post(who.b, '/account/verify/code', { code });
    expect(done.finalUrl).toBe(`${t.issuer}/account/invitations`);

    const other = await sendCode('https://evil.example/steal');
    const back = await post(who.b, '/account/verify/code', { code: other });
    expect(back.finalUrl).toBe(`${t.issuer}/account`);
  });
});

describe('the cleaned name and the purpose', () => {
  it('cleans a name for storage', () => {
    expect(cleanName('  Pekka\u202e  Virtanen ')).toBe('Pekka Virtanen');
    expect(tr('fi', 'join_title')).toBe('Liity tällä kutsulla');
    expect(tr('sv', 'invite_passkey_title')).toBe('Skapa en lösennyckel');
  });
});

describe('the leader pages of the first fixes', () => {
  it('shows the link once, with Copy, and Share only when the browser can share', async () => {
    const who = await leader(['leaders', 'rota']);
    const page = await who.b.go(`${t.issuer}/account/invitations`);
    const form = /name="form" value="([^"]+)"/.exec(page.body)?.[1] ?? '';
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)?.[1] ?? '';
    const made = await who.b.go(`${t.issuer}/account/invitations`, {
      method: 'POST',
      headers: { 'content-type': FORM },
      body: new URLSearchParams({
        csrf,
        form,
        purpose: 'Result page check',
        groups: String(gid.rota),
        max_uses: '1',
        days: '7',
      }),
    });
    expect(made.res.status).toBe(200);
    expect(made.body).toContain('id="inv-link"');
    expect(made.body).toMatch(/id="inv-link"[^>]*value="[^"]*\/invite\/[^"]+"/);
    expect(made.body).toContain('id="inv-copy"');
    expect(made.body).toMatch(/<button type="button" id="inv-share" hidden>/);
    expect(made.body).toContain('<img class="inv-qr"');
    expect(made.body).toContain(tr('en', 'invitations_result_copy'));
  });

  it('gives the revoked text only to a revoked invitation, and nothing to a used-up one', async () => {
    const who = await leader(['leaders', 'rota']);
    const revoked = await link(who.id, { groups: ['rota'] });
    const used = await link(who.id, { groups: ['rota'] });
    await t.pool.query('UPDATE invitations SET revoked_at = now() WHERE id = $1', [revoked.id]);
    await t.pool.query('UPDATE invitations SET use_count = max_uses WHERE id = $1', [used.id]);

    const onRevoked = await who.b.go(`${t.issuer}/account/invitations/${revoked.id}`);
    expect(onRevoked.body).toContain(tr('en', 'invitations_detail_revoked'));

    const onUsed = await who.b.go(`${t.issuer}/account/invitations/${used.id}`);
    expect(onUsed.body).not.toContain(tr('en', 'invitations_detail_revoked'));
    expect(onUsed.body).not.toContain(tr('en', 'invitations_detail_revoke_help'));
  });
});

/** A logger that records nothing, for the functions that take one. */
const silent = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * Asserts that a promise rejects with an InviteError.
 * @param {Promise<unknown>} promise
 * @param {number} [status]
 */
async function expectRefused(promise, status = 403) {
  const err = await promise.then(
    () => null,
    (e) => e,
  );
  expect(err).not.toBeNull();
  expect(err.status).toBe(status);
}

// Hash helper kept for the audit checks above.
void hashOf;

describe('the review fixes of phase 3', () => {
  /** An account with the named groups, signed in through the browser. */
  /** @param {string[]} [names] */
  async function member(names = []) {
    const who = await person(names);
    const auth = await enroll(who);
    return { ...who, auth, b: await signIn(auth) };
  }

  /**
   * A new person's pending join on a link for several people.
   * @param {string} leaderId
   * @param {string} name
   */
  async function pendingPerson(leaderId, name) {
    const made = await link(leaderId, { groups: ['rota'], maxUses: 3 });
    const flow = await startFlow(made.token, name);
    expect((await finishFlow(flow)).status).toBe(303);
    const [user] = await rowsOf('SELECT id FROM users WHERE display_name = $1', [name]);
    const join = (await listPendingJoinsFor({ pool: t.pool, config: t.config }, leaderId)).find(
      (j) => j.userId === user.id,
    );
    return { user, joinId: /** @type {any} */ (join).id };
  }

  it('clears the offer when an existing person opens a link already joined, so /account opens', async () => {
    const who = await leader();
    const open = await link(who.id, { groups: ['rota'], maxUses: 3 });
    const existing = await member();
    await acceptLink(existing.b, open.token);
    // The same link again as an existing account: the offer is set, the page finds the join and
    // answers "already". That answer ends the offer, so the account page must open at once.
    const again = await existing.b.post(`${t.issuer}/invite/${open.token}/existing`, {});
    expect(again.body).toContain('You have already joined with this invitation.');
    const account = await existing.b.go(`${t.issuer}/account`);
    expect(account.res.status).toBe(200);
    expect(account.finalUrl).toBe(`${t.issuer}/account`);
  });

  it('escapes a group name once: an ampersand shows as one ampersand', () => {
    // Group names may not hold "&" (test/groupName.test.js), so the page is called directly.
    const html = joinPage(
      { config: t.config, locale: 'en' },
      {
        basePath: '',
        csrf: 'x',
        inviter: 'Ann',
        purpose: 'Rota',
        groups: [{ name: 'A & B', description: '' }],
        maxUses: 1,
      },
    );
    // esc() writes "&" as "&#38;"; a second escape would turn that into "&#38;#38;".
    expect(html).toContain('A &#38; B');
    expect(html).not.toContain('#38;#38;');
  });

  it('answers two parallel posts by one person with one join, and no unique-key error', async () => {
    const who = await leader();
    const deps = { pool: t.pool, config: t.config };

    const single = await link(who.id, { groups: ['rota'], maxUses: 1 });
    const one = await person([]);
    const first = await Promise.all([
      joinExisting(deps, one.id, single.token),
      joinExisting(deps, one.id, single.token),
    ]);
    expect(first.filter((/** @type {any} */ r) => r.ok && !r.already)).toHaveLength(1);
    expect(first.filter((/** @type {any} */ r) => r.ok && r.already)).toHaveLength(1);
    expect(await rowsOf('SELECT use_count FROM invitations WHERE id = $1', [single.id])).toEqual([
      { use_count: 1 },
    ]);

    const several = await link(who.id, { groups: ['rota'], maxUses: 3 });
    const two = await person([]);
    const second = await Promise.all([
      joinExisting(deps, two.id, several.token),
      joinExisting(deps, two.id, several.token),
    ]);
    expect(second.filter((/** @type {any} */ r) => r.ok && !r.already)).toHaveLength(1);
    expect(second.filter((/** @type {any} */ r) => r.ok && r.already)).toHaveLength(1);
    expect(await rowsOf('SELECT use_count FROM invitations WHERE id = $1', [several.id])).toEqual([
      { use_count: 1 },
    ]);
  });

  it('lets an approve and a reject of one join race: one decision, no deadlock, no pg error', async () => {
    const who = await leader();
    const deps = { pool: t.pool, config: t.config };
    for (let round = 0; round < 5; round++) {
      const { joinId } = await pendingPerson(who.id, `Race ${++seq}`);
      const outcomes = await Promise.allSettled([
        approveJoin(deps, who.id, joinId),
        rejectJoin(deps, who.id, joinId),
      ]);
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      const lost = /** @type {PromiseRejectedResult} */ (
        outcomes.find((o) => o.status === 'rejected')
      );
      expect(lost.reason).toBeInstanceOf(InviteError);
      expect(['not_found', 'not_pending']).toContain(lost.reason.code);
    }
  });

  it('allows a burst of 300 requests from one address without a 429', async () => {
    // The bucket starts with 300 tokens and refills during the test, so a burst of 300 is always
    // allowed. The refusal itself is covered by test/rateLimit.test.js; a 301st request here would
    // depend on how fast the test runs.
    const ip = `10.9.${++ipSeq}.1`;
    const answers = await Promise.all(
      Array.from({ length: 300 }, (_, i) =>
        fetch(`${t.issuer}/invite/no-such-link-${i}`, {
          headers: { 'x-forwarded-for': ip },
          redirect: 'manual',
        }).then((res) => res.status),
      ),
    );
    expect(answers.every((status) => status === 404)).toBe(true);
  }, 60_000);

  it('shows the invalid-link page without a link to the account', () => {
    const html = inviteInvalidPage({ config: t.config, locale: 'en' });
    // The footer has a privacy link of its own; only a link to the account page is refused.
    expect(html).not.toMatch(/href="[^"]*\/account"/);
    expect(html).not.toContain('Back to account');
  });

  it('says "Omalle tilille" for the Finnish welcome link', () => {
    expect(tr('fi', 'welcome_to_account')).toBe('Omalle tilille');
  });
});
