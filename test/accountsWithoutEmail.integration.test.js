import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as client from 'openid-client';
import { encodeCursor } from '../src/admin/paging.js';
import { t as tr } from '../src/i18n.js';
import * as passkeys from '../src/passkeys.js';
import { buildUserEmailMail } from '../src/mail.js';
import {
  checkUserEmailShape,
  confirmUserEmail,
  deleteExpiredUserEmailRequests,
  requestUserEmail,
  UserEmailError,
} from '../src/userEmail.js';
import { deleteInactiveUsers, warnInactiveUsers } from '../src/jobs/cleanup.js';
import { createAuthenticator } from './helpers/authenticator.js';
import { startAdmin } from './helpers/admin.js';
import { browser, REDIRECT, startTunnus } from './helpers/harness.js';

/**
 * Accounts without an address (docs/invitations-plan.md, phase 1): the database rules, sign-in
 * claims, the passkey rules, the admin API paging and refusals, every account page, confirming an
 * address on the account page, and cleanup. Nothing creates these accounts yet; the tests make them
 * with SQL.
 */

const FORM = 'application/x-www-form-urlencoded';
const DAY = 86_400_000;

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let c;

beforeAll(async () => {
  // The issuer is http://localhost:<port>, so the RP ID is localhost and passkeys can be used.
  t = await startAdmin({
    schema: 'tunnus_no_email_it',
    hostname: 'localhost',
    env: { PASSKEYS_ENABLED: 'true', PASSKEY_RP_ID: 'localhost', AGENTS_ENABLED: 'true' },
  });
  c = await startTunnus({ schema: 'tunnus_no_email_cleanup_it', hostname: 'localhost' });
});

afterAll(async () => {
  await t?.close();
  await c?.close();
});

let seq = 0;

/**
 * A person who joined by invitation and has no address, made with SQL.
 * @param {string} [label]
 * @param {string[]} [groups] group names to give them
 */
async function invited(label = 'invited', groups = []) {
  const name = `Invited ${label} ${++seq}`;
  const { rows } = await t.pool.query(
    'INSERT INTO users (email, display_name, joined_by_invite) VALUES (NULL, $1, true) RETURNING id',
    [name],
  );
  const id = /** @type {string} */ (rows[0].id);
  await addGroups(id, groups);
  return { id, displayName: name, email: null };
}

/**
 * A person with an address, made with SQL.
 * @param {string} [label]
 */
async function withAddress(label = 'person') {
  const email = `${label}-${++seq}@example.org`;
  // Confirmed, so a passkey sign-in does not ask for an emailed code.
  const { rows } = await t.pool.query(
    'INSERT INTO users (email, display_name, last_email_verified_at) VALUES ($1, $2, now()) RETURNING id',
    [email, 'Person With Address'],
  );
  return { id: /** @type {string} */ (rows[0].id), email, displayName: 'Person With Address' };
}

/** @param {string} userId @param {string[]} groups */
async function addGroups(userId, groups) {
  for (const name of groups) {
    const { rows } = await t.pool.query(
      'INSERT INTO groups (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id',
      [name],
    );
    await t.pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)', [
      userId,
      rows[0].id,
    ]);
  }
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
  const opts = await passkeys.registrationOptions(t.pool, t.config, {
    binding,
    user: { id: user.id, email: /** @type {string} */ (user.email), displayName: user.displayName },
  });
  if (!opts.ok) throw new Error(`registration refused: ${opts.reason}`);
  const result = await passkeys.verifyRegistration(t.pool, t.config, {
    binding,
    user: { id: user.id, email: /** @type {string} */ (user.email), displayName: user.displayName },
    response: auth.register(opts.options),
    name: 'My phone',
  });
  if (!result.ok) throw new Error(`registration failed: ${result.reason}`);
  return { auth, passkeyId: result.passkeyId, options: opts.options };
}

/**
 * @param {string} sql
 * @param {unknown[]} [params]
 * @returns {Promise<number>}
 */
const countOf = async (sql, params = []) => Number((await t.pool.query(sql, params)).rows[0].n);

/**
 * Sign a browser in to /account with a passkey (the account login page). The browser is then fresh
 * for passkey changes, and no emailed code is asked (the person has no address).
 * @param {ReturnType<typeof newAuth>} auth
 */
async function accountSignIn(auth) {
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
 * The CSRF token of the account page, as a browser has it.
 * @param {ReturnType<typeof browser>} b
 */
async function csrfOf(b) {
  const { body } = await b.go(`${t.issuer}/account`);
  const token = /name="csrf" value="([^"]+)"/.exec(body)?.[1];
  if (!token) throw new Error('no csrf token on the account page');
  return token;
}

/**
 * A POST from the browser, as a form.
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
 * The newest mail the harness recorded, after waiting for more than `before` mails.
 * @param {number} before
 */
async function nextMail(before) {
  await vi.waitFor(() => expect(t.mails.length).toBeGreaterThan(before));
  return /** @type {any} */ (t.mails.at(-1));
}

/**
 * Sign a person in through the OIDC flow with their passkey (the browser then has an OIDC session,
 * but no fresh proof for the account changes).
 * @param {ReturnType<typeof newAuth>} auth
 */
async function oidcSignIn(auth) {
  const b = browser('en');
  const { page, verifier, state } = await t.startAuth(b);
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
  expect(done.finalUrl.startsWith(REDIRECT), 'OIDC passkey sign-in reaches the relying party').toBe(
    true,
  );
  return { b, callback: done.finalUrl, verifier, state };
}

/** Every body must read as a page, not as a stringified empty value. */
function expectNoEmptyValues(/** @type {string} */ body) {
  expect(body).not.toMatch(/>\s*null\s*</);
  expect(body).not.toContain('undefined');
  expect(body).not.toContain('null@');
}

describe('the database rules', () => {
  it('accepts a person with no address who joined by invitation', async () => {
    const who = await invited('dbok');
    const { rows } = await t.pool.query('SELECT email, joined_by_invite FROM users WHERE id = $1', [
      who.id,
    ]);
    expect(rows[0]).toEqual({ email: null, joined_by_invite: true });
  });

  it('refuses a person with no address who did not join by invitation', async () => {
    await expect(
      t.pool.query("INSERT INTO users (email, display_name) VALUES (NULL, 'No invite')"),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('refuses an administrator with no address', async () => {
    await expect(
      t.pool.query(
        "INSERT INTO users (email, display_name, joined_by_invite, is_admin) VALUES (NULL, 'Admin', true, true)",
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('refuses an agent with no address', async () => {
    const owner = await withAddress('owner');
    await expect(
      t.pool.query(
        "INSERT INTO users (email, display_name, joined_by_invite, account_type, owner_user_id) VALUES (NULL, 'Agent', true, 'agent', $1)",
        [owner.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('keeps the lower-case rule for an address that is given', async () => {
    await expect(
      t.pool.query("INSERT INTO users (email, display_name) VALUES ('Upper@Example.org', 'Up')"),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('sign-in and claims for a person without an address', () => {
  it('the ID token, the access token and userinfo carry no email keys', async () => {
    const who = await invited('claims');
    const auth = newAuth();
    await enroll(who, auth);
    const { callback, verifier, state } = await oidcSignIn(auth);
    const tokens = await client.authorizationCodeGrant(t.rp, new URL(callback), {
      pkceCodeVerifier: verifier,
      expectedState: state,
      idTokenExpected: true,
    });
    const idClaims = tokens.claims() ?? {};
    const userinfo = await client.fetchUserInfo(t.rp, tokens.access_token, who.id);
    for (const payload of [idClaims, userinfo]) {
      expect(payload).not.toHaveProperty('email');
      expect(payload).not.toHaveProperty('email_verified');
    }
    expect(idClaims).toMatchObject({ sub: who.id, name: who.displayName });
    expect(userinfo).toMatchObject({ sub: who.id, name: who.displayName });
  });

  it('is named by its display name to the authenticator', async () => {
    const who = await invited('name');
    const opts = await passkeys.registrationOptions(t.pool, t.config, {
      binding: `reg-${randomUUID()}`,
      user: { id: who.id, email: /** @type {any} */ (who.email), displayName: who.displayName },
    });
    if (!opts.ok) throw new Error('refused');
    expect(opts.options.user.name).toBe(who.displayName);
    expect(opts.options.user.displayName).toBe(who.displayName);
  });

  it('keeps its last passkey: the second one can go, the last one cannot', async () => {
    const who = await invited('lastkey');
    const first = await enroll(who);
    expect(await passkeys.removePasskey(t.pool, who.id, first.passkeyId)).toBe(false);
    const second = await enroll(who, newAuth());
    expect(await passkeys.removePasskey(t.pool, who.id, first.passkeyId)).toBe(true);
    expect(await passkeys.removePasskey(t.pool, who.id, second.passkeyId)).toBe(false);
    expect(
      await countOf('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [who.id]),
    ).toBe(1);
  });

  it('does not need an emailed code for a passkey sign-in', async () => {
    const who = await invited('nocode');
    const auth = newAuth();
    await enroll(who, auth);
    // The re-verification rule is on, and the address was never confirmed: still no code.
    const before = t.mails.length;
    await oidcSignIn(auth);
    expect(t.mails.length).toBe(before);
  });
});

describe('the admin API for accounts without an address', () => {
  it('shows the address as null and the invitation flag', async () => {
    const who = await invited('api');
    const res = await t.api('GET', `/users/${who.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      email: null,
      joined_by_invite: true,
      groups: expect.any(Array),
    });
  });

  it('refuses making such a person an administrator with 409 email_required', async () => {
    const who = await invited('notadmin');
    const res = await t.api('PATCH', `/users/${who.id}`, { body: { is_admin: true } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('email_required');
    expect(
      await countOf('SELECT count(*)::int AS n FROM users WHERE id = $1 AND is_admin', [who.id]),
    ).toBe(0);
  });

  it('allows an administrator when the same request gives an address', async () => {
    const who = await invited('givesaddress');
    const email = `given-${++seq}@example.org`;
    const res = await t.api('PATCH', `/users/${who.id}`, { body: { is_admin: true, email } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ email, is_admin: true, joined_by_invite: true });
  });

  it('refuses a TOTP setup for a person with no address', async () => {
    const who = await invited('totp');
    const res = await t.api('POST', `/users/${who.id}/totp`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('email_required');
  });

  it('can set an address with PATCH, and creating a user still needs one', async () => {
    const who = await invited('patch');
    const email = `patched-${++seq}@example.org`;
    const res = await t.api('PATCH', `/users/${who.id}`, { body: { email } });
    expect(res.status).toBe(200);
    expect(res.body.email).toBe(email);
    const created = await t.api('POST', '/users', { body: { display_name: 'No address' } });
    expect(created.status).toBe(400);
  });
});

describe('paging across the address border', () => {
  /**
   * Every page of a list, with the given page size, in order.
   * @param {string} path
   * @param {number} limit
   */
  async function allPages(path, limit) {
    /** @type {any[]} */
    const out = [];
    let cursor = null;
    for (let i = 0; i < 200; i++) {
      const sep = path.includes('?') ? '&' : '?';
      const url = `${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await t.api('GET', url);
      expect(res.status).toBe(200);
      out.push(...res.body.items);
      cursor = res.body.next_cursor;
      if (!cursor) return out;
    }
    throw new Error('too many pages');
  }

  it('returns every person once, in email order with those without an address last', async () => {
    const before = await t.pool.query(
      "SELECT id FROM users WHERE account_type = 'person' ORDER BY email ASC NULLS LAST, id ASC",
    );
    const expected = before.rows.map((r) => r.id);
    await invited('page-a');
    await invited('page-b');
    await withAddress('page-c');
    const ordered = (
      await t.pool.query(
        "SELECT id FROM users WHERE account_type = 'person' ORDER BY email ASC NULLS LAST, id ASC",
      )
    ).rows.map((r) => r.id);
    for (const limit of [1, 2]) {
      const items = await allPages('/users', limit);
      const ids = items.map((u) => u.id);
      expect(new Set(ids).size, `page size ${limit}: no repeats`).toBe(ids.length);
      expect(ids, `page size ${limit}: every person`).toEqual(ordered);
    }
    expect(ordered.length).toBeGreaterThan(expected.length);
    // The address-less people sit after every address.
    const items = await allPages('/users', 1);
    const firstNull = items.findIndex((u) => u.email === null);
    expect(firstNull).toBeGreaterThan(0);
    expect(items.slice(firstNull).every((u) => u.email === null)).toBe(true);
  });

  it('pages a group the same way, with page sizes 1 and 2', async () => {
    const made = await t.api('POST', '/groups', { body: { name: 'paging/group' } });
    const gid = made.body.id;
    const people = [await invited('g-a'), await invited('g-b'), await withAddress('g-c')];
    for (const p of people) {
      await t.api('PUT', `/groups/${gid}/members/${p.id}`);
    }
    const { rows } = await t.pool.query(
      `SELECT ug.user_id FROM user_groups ug JOIN users u ON u.id = ug.user_id
        WHERE ug.group_id = $1 ORDER BY u.email ASC NULLS LAST, u.id ASC`,
      [gid],
    );
    for (const limit of [1, 2]) {
      const items = await allPages(`/groups/${gid}/members`, limit);
      expect(items.map((m) => m.user_id)).toEqual(rows.map((r) => r.user_id));
    }
  });

  it('refuses a plain cursor from before sealing, even one that carries only the address', async () => {
    const all = /** @type {any[]} */ (await allPages('/users', 200));
    const first = all.find((/** @type {any} */ u) => u.email !== null);
    const plainCursor = Buffer.from(JSON.stringify({ email: first.email }), 'utf8').toString(
      'base64url',
    );
    const res = await t.api('GET', `/users?limit=2&cursor=${plainCursor}`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_request');
    // A cursor with neither shape is refused.
    const bad = await t.api(
      'GET',
      `/users?cursor=${encodeCursor({ id: 'x' }, t.config.keyEncryptionSecret)}`,
    );
    expect(bad.status).toBe(400);
  });
});

describe('the account pages', () => {
  it('every page renders for them, with no "null" or "undefined" text', async () => {
    const who = await invited('pages');
    const auth = newAuth();
    await enroll(who, auth);
    const b = await accountSignIn(auth);
    for (const path of ['/account', '/account/passkeys', '/account/email', '/account/agents']) {
      const res = await b.go(`${t.issuer}${path}`);
      expect(res.res.status, path).toBe(200);
      expectNoEmptyValues(res.body);
    }
  });

  it('the account page says there is no address and links to the address section', async () => {
    const who = await invited('linkpage');
    const auth = newAuth();
    await enroll(who, auth);
    const b = await accountSignIn(auth);
    const { body } = await b.go(`${t.issuer}/account`);
    expect(body).toContain(tr('en', 'account_email_none'));
    expect(body).toContain(`${t.issuer}/account/email`.replace(t.origin, ''));
    // The address row links to adding one. No TOTP row and no "add an address first" line: TOTP
    // needs the address, so neither is shown to a person without one.
    expect(body).toContain(tr('en', 'account_address_add_link'));
    expect(body).not.toContain(tr('en', 'account_email_add_first'));
    expect(body).not.toContain(tr('en', 'account_totp_title'));
    expect(body).not.toContain('/account/verify"');
  });

  it('the account page keeps the TOTP row for a person with an address', async () => {
    const who = await invited('totprow');
    const auth = newAuth();
    await enroll(who, auth);
    // The address is set directly, with a fresh check, so the page is the one for a person with one.
    await t.pool.query(
      'UPDATE users SET email = $2, last_email_verified_at = now() WHERE id = $1',
      [who.id, 'totprow@example.org'],
    );
    const b = await accountSignIn(auth);
    const { body } = await b.go(`${t.issuer}/account`);
    expect(body).toContain(tr('en', 'account_totp_title'));
    expect(body).not.toContain(tr('en', 'account_address_add_link'));
    expect(body).not.toContain(tr('en', 'account_email_add_first'));
  });

  it('the account page does not link to MCP pseudonyms for a person who is not staff', async () => {
    // The link to the MCP identities page is for staff only (that page answers 403 to others).
    const who = await invited('mcplink');
    const auth = newAuth();
    await enroll(who, auth);
    const b = await accountSignIn(auth);
    const { body } = await b.go(`${t.issuer}/account`);
    expect(body).not.toContain(tr('en', 'account_mcp_link'));
    expect(body).not.toContain('/account/mcp-identities');
  });

  it('removing a passkey sends no notice mail to a person without an address', async () => {
    const who = await invited('removeknown');
    const first = newAuth();
    const firstEnrolled = await enroll(who, first);
    const second = await enroll(who, newAuth());
    const b = await accountSignIn(first);
    const csrf = await csrfOf(b);
    const before = t.mails.length;
    const removed = await post(b, `/account/passkeys/${second.passkeyId}/remove`, { csrf });
    expect(removed.finalUrl).toContain('notice=passkeys_notice_removed');
    expect(t.mails.length).toBe(before);
    expect(
      await countOf('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [who.id]),
    ).toBe(1);
    expect(firstEnrolled.passkeyId).toBeTruthy();
  });
});

describe('confirming an address on the account page', () => {
  it('asks for a code, stores the address, and then signs in with an emailed code', async () => {
    const who = await invited('confirm');
    const auth = newAuth();
    await enroll(who, auth);
    const b = await accountSignIn(auth);
    const csrf = await csrfOf(b);
    const email = `own-${++seq}@example.org`;

    const before = t.mails.length;
    const asked = await post(b, '/account/email', { csrf, email });
    expect(asked.finalUrl).toBe(`${t.issuer}/account/email`);
    const mail = await nextMail(before);
    expect(mail.to).toBe(email);
    expect(mail.text).toBe('user-email');
    expect(asked.body).toContain(tr('en', 'account_email_confirm'));

    // The address is not stored until the code is typed.
    expect(
      await countOf('SELECT count(*)::int AS n FROM users WHERE id = $1 AND email IS NULL', [
        who.id,
      ]),
    ).toBe(1);

    const done = await post(b, '/account/email/confirm', { csrf, code: mail.code });
    expect(done.finalUrl).toBe(`${t.issuer}/account?email_notice=account_email_added`);
    expect(done.body).toContain(tr('en', 'account_email_added'));
    const { rows } = await t.pool.query(
      'SELECT email, last_email_verified_at FROM users WHERE id = $1',
      [who.id],
    );
    expect(rows[0].email).toBe(email);
    expect(rows[0].last_email_verified_at).not.toBeNull();

    // The address now signs the person in with an emailed code.
    const login = browser('en');
    const sent = t.mails.length;
    await login.go(`${t.issuer}/account/login`, {
      method: 'POST',
      headers: { 'content-type': FORM },
      body: new URLSearchParams({ email }),
    });
    const code = await nextMail(sent);
    const signedIn = await login.go(`${t.issuer}/account/login/code`, {
      method: 'POST',
      headers: { 'content-type': FORM },
      body: new URLSearchParams({ code: code.code }),
    });
    expect(signedIn.finalUrl).toBe(`${t.issuer}/account`);
    expect(signedIn.body).toContain(email);
  });

  it('gives a taken address the same answer as a free one: no mail, and the code never works', async () => {
    const holder = await withAddress('holder');
    const who = await invited('taken');
    const auth = newAuth();
    await enroll(who, auth);
    const b = await accountSignIn(auth);
    const csrf = await csrfOf(b);

    const before = t.mails.length;
    const asked = await post(b, '/account/email', { csrf, email: holder.email });
    expect(asked.finalUrl).toBe(`${t.issuer}/account/email`);
    expect(asked.body).not.toContain(tr('en', 'account_email_limited'));
    expect(t.mails.length).toBe(before);
    expect(asked.body).toContain(holder.email);

    const wrong = await post(b, '/account/email/confirm', { csrf, code: '000000' });
    expect(wrong.finalUrl).toBe(`${t.issuer}/account/email?error=account_email_wrong`);
    expect(
      await countOf('SELECT count(*)::int AS n FROM users WHERE id = $1 AND email IS NULL', [
        who.id,
      ]),
    ).toBe(1);
  });

  it('counts wrong codes: after five the right code is refused too', async () => {
    const who = await invited('attempts');
    const auth = newAuth();
    await enroll(who, auth);
    const b = await accountSignIn(auth);
    const csrf = await csrfOf(b);
    const email = `attempts-${++seq}@example.org`;
    const before = t.mails.length;
    await post(b, '/account/email', { csrf, email });
    const mail = await nextMail(before);
    for (let i = 0; i < 5; i++) {
      const wrong = await post(b, '/account/email/confirm', {
        csrf,
        code: mail.code === '000000' ? '111111' : '000000',
      });
      expect(wrong.finalUrl).toContain('account_email_wrong');
    }
    const locked = await post(b, '/account/email/confirm', { csrf, code: mail.code });
    expect(locked.finalUrl).toContain('account_email_wrong');
    expect(
      await countOf('SELECT count(*)::int AS n FROM users WHERE id = $1 AND email IS NULL', [
        who.id,
      ]),
    ).toBe(1);
  });

  it('refuses an expired request', async () => {
    const who = await invited('expired');
    const auth = newAuth();
    await enroll(who, auth);
    const b = await accountSignIn(auth);
    const csrf = await csrfOf(b);
    const email = `expired-${++seq}@example.org`;
    const before = t.mails.length;
    await post(b, '/account/email', { csrf, email });
    const mail = await nextMail(before);
    await t.pool.query(
      "UPDATE user_email_requests SET expires_at = now() - interval '1 minute' WHERE user_id = $1",
      [who.id],
    );
    const late = await post(b, '/account/email/confirm', { csrf, code: mail.code });
    expect(late.finalUrl).toContain('account_email_wrong');
    expect(
      await countOf('SELECT count(*)::int AS n FROM users WHERE id = $1 AND email IS NULL', [
        who.id,
      ]),
    ).toBe(1);
  });

  it('refuses an address on the deny list, and an agent domain, with a specific answer and no mail', async () => {
    const who = await invited('denied');
    const auth = newAuth();
    await enroll(who, auth);
    const b = await accountSignIn(auth);
    const csrf = await csrfOf(b);
    const before = t.mails.length;
    const denied = await post(b, '/account/email', { csrf, email: 'ext-someone@example.org' });
    expect(denied.finalUrl).toBe(`${t.issuer}/account/email?error=account_email_domain`);
    const agentDomain = await post(b, '/account/email', { csrf, email: 'x@agents.invalid' });
    expect(agentDomain.finalUrl).toBe(`${t.issuer}/account/email?error=account_email_domain`);
    expect(t.mails.length).toBe(before);
  });

  it('does not limit addresses to the allow list (SIGNUP_EMAIL_ALLOW does not apply)', async () => {
    const config = {
      signupAllow: '*@example.org',
      signupDeny: '',
      keyEncryptionSecret: t.config.keyEncryptionSecret,
      limits: t.config.limits,
    };
    const who = await invited('outside');
    const sent = await requestUserEmail(
      { pool: t.pool, config },
      who.id,
      'someone@elsewhere.example',
    );
    expect(sent.outcome).toBe('pending');
    expect(sent.send?.email).toBe('someone@elsewhere.example');
    await t.pool.query('DELETE FROM user_email_requests WHERE user_id = $1', [who.id]);
  });

  it('refuses a person who is not fresh, with a redirect to the passkey page and no mail', async () => {
    const who = await invited('notfresh');
    const auth = newAuth();
    await enroll(who, auth);
    const { b } = await oidcSignIn(auth);
    const before = t.mails.length;
    const res = await b.go(`${t.issuer}/account/email`);
    expect(res.finalUrl).toBe(`${t.issuer}/account/passkeys`);
    expect(t.mails.length).toBe(before);
  });

  it('refuses staff and people who already have an address, with a redirect and no mail', async () => {
    const staff = await invited('staff', ['admin']);
    const staffAuth = newAuth();
    await enroll(staff, staffAuth);
    const staffBrowser = await accountSignIn(staffAuth);
    const before = t.mails.length;
    const page = await staffBrowser.go(`${t.issuer}/account/email`);
    expect(page.finalUrl).toBe(`${t.issuer}/account`);
    const csrf = await csrfOf(staffBrowser);
    const asked = await post(staffBrowser, '/account/email', {
      csrf,
      email: `staff-${++seq}@example.org`,
    });
    expect(asked.finalUrl).toBe(`${t.issuer}/account`);

    const withMail = await withAddress('hasmail');
    const withAuth = newAuth();
    await enroll(withMail, withAuth);
    const other = await accountSignIn(withAuth);
    const redirected = await other.go(`${t.issuer}/account/email`);
    expect(redirected.finalUrl).toBe(`${t.issuer}/account`);
    expect(t.mails.length).toBe(before);
  });

  it('cancels a pending request', async () => {
    const who = await invited('cancel');
    const auth = newAuth();
    await enroll(who, auth);
    const b = await accountSignIn(auth);
    const csrf = await csrfOf(b);
    const before = t.mails.length;
    await post(b, '/account/email', { csrf, email: `cancel-${++seq}@example.org` });
    await nextMail(before);
    const cancelled = await post(b, '/account/email/cancel', { csrf });
    expect(cancelled.finalUrl).toBe(`${t.issuer}/account/email`);
    expect(
      await countOf('SELECT count(*)::int AS n FROM user_email_requests WHERE user_id = $1', [
        who.id,
      ]),
    ).toBe(0);
  });

  it('the mail carries the code, not a link, and says it may be ignored', async () => {
    for (const locale of /** @type {const} */ (['fi', 'sv', 'en'])) {
      const mail = buildUserEmailMail(t.config, { code: '424242', locale });
      expect(mail.subject.length).toBeGreaterThan(0);
      expect(mail.text.startsWith(tr(locale, 'mail_user_email_body', { code: '424242' }))).toBe(
        true,
      );
      // The footer carries the privacy notice's address; the body itself carries no link.
      expect(tr(locale, 'mail_user_email_body', { code: '424242' })).not.toMatch(/https?:\/\//);
    }
    expect(buildUserEmailMail(t.config, { code: '424242', locale: 'en' }).text).toMatch(
      /if you did not/i,
    );
  });
});

describe('the address check rules (src/userEmail.js)', () => {
  it('refuses a malformed address with a specific answer', () => {
    expect(() => checkUserEmailShape(t.config, 'not-an-address')).toThrow(UserEmailError);
    try {
      checkUserEmailShape(t.config, 'not-an-address');
    } catch (err) {
      expect(/** @type {UserEmailError} */ (err).code).toBe('invalid_email');
    }
  });

  it('a taken address is answered like a free one (checked against the database)', async () => {
    const holder = await withAddress('answer');
    const who = await invited('answer');
    const first = await requestUserEmail({ pool: t.pool, config: t.config }, who.id, holder.email);
    const second = await requestUserEmail(
      { pool: t.pool, config: t.config },
      who.id,
      `free-${++seq}@example.org`,
    );
    expect(first.outcome).toBe(second.outcome);
    expect(first.send).toBeNull();
    expect(second.send).not.toBeNull();
  });

  it('expired requests are removed a day after they expired, by the cleanup', async () => {
    const who = await invited('purge');
    await requestUserEmail(
      { pool: t.pool, config: t.config },
      who.id,
      `purge-${++seq}@example.org`,
    );
    await t.pool.query(
      "UPDATE user_email_requests SET expires_at = now() - interval '2 days' WHERE user_id = $1",
      [who.id],
    );
    expect(await deleteExpiredUserEmailRequests(t.pool, new Date())).toBeGreaterThanOrEqual(1);
    expect(
      await countOf('SELECT count(*)::int AS n FROM user_email_requests WHERE user_id = $1', [
        who.id,
      ]),
    ).toBe(0);
  });

  it('confirming a request for someone who now has an address changes nothing', async () => {
    const who = await invited('already');
    const first = await requestUserEmail(
      { pool: t.pool, config: t.config },
      who.id,
      `already-${++seq}@example.org`,
    );
    expect(first.send).not.toBeNull();
    const { code } = /** @type {{ code: string }} */ (first.send);
    await t.pool.query('UPDATE users SET email = $2 WHERE id = $1', [
      who.id,
      `set-${++seq}@example.org`,
    ]);
    const late = await confirmUserEmail({ pool: t.pool, config: t.config }, who.id, code);
    expect(late.outcome).toBe('invalid');
  });
});

describe('cleanup leaves them alone', () => {
  it('warns and deletes neither invited people nor people without an address', async () => {
    const now = new Date();
    const normal = await c.pool.query(
      "INSERT INTO users (email, display_name, last_login_at) VALUES ('normal-cleanup@example.org', 'Normal', now() - interval '2 years') RETURNING id",
    );
    const invitedRow = await c.pool.query(
      "INSERT INTO users (email, display_name, joined_by_invite, last_login_at, status) VALUES (NULL, 'Invited cleanup', true, now() - interval '2 years', 'disabled') RETURNING id",
    );
    const warned = /** @type {string[]} */ ([]);
    const mailer = {
      /** @param {string} to */
      async sendInactiveWarning(to) {
        warned.push(to);
      },
    };
    const logger = { warn() {}, info() {}, debug() {} };
    await warnInactiveUsers({
      pool: c.pool,
      config: c.config,
      mailer: /** @type {any} */ (mailer),
      logger: /** @type {any} */ (logger),
      now,
      cap: 100,
    });
    expect(warned).toContain('normal-cleanup@example.org');
    expect(warned.every((to) => typeof to === 'string' && to.includes('@'))).toBe(true);

    // Deletion is due 365 days after the last sign-in and 30 days after the warning: move the clock on.
    const later = new Date(now.getTime() + 40 * DAY);
    const deleted = await deleteInactiveUsers({ pool: c.pool, config: c.config, now: later });
    expect(deleted).toBeGreaterThanOrEqual(1);
    const left = await c.pool.query('SELECT id FROM users WHERE id = $1', [invitedRow.rows[0].id]);
    expect(left.rows).toHaveLength(1);
    const gone = await c.pool.query('SELECT id FROM users WHERE id = $1', [normal.rows[0].id]);
    expect(gone.rows).toHaveLength(0);
  });
});
