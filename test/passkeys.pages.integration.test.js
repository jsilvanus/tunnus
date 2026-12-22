import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createUser } from '../src/accounts.js';
import { createAgent } from '../src/agents.js';
import { LOCALES, t as tr } from '../src/i18n.js';
import * as passkeys from '../src/passkeys.js';
import { deriveSubkey, encryptWithKey } from '../src/oidc/keys.js';
import { createAuthenticator } from './helpers/authenticator.js';
import { browser, REDIRECT, startTunnus } from './helpers/harness.js';

/**
 * The passkey pages (docs/passkeys-plan.md, phase 2): the sign-in button and its script, the
 * account sign-in, the passkey page with its forms and CSRF, the freshness rule, the notices, and
 * the feature switched off.
 */

const FORM = 'application/x-www-form-urlencoded';
const PAGE_CSP_OFF =
  "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; frame-ancestors 'none'";

/** @typedef {Awaited<ReturnType<typeof startTunnus>>} Harness */

/** @type {Harness} */
let t;
/** Feature off. */
/** @type {Harness} */
let off;
/** Feature on, with the email check turned off (0 days). */
/** @type {Harness} */
let zero;

beforeAll(async () => {
  t = await startTunnus({
    schema: 'tunnus_passkeys_pages_test',
    hostname: 'localhost',
    env: { PASSKEYS_ENABLED: 'true', PASSKEY_RP_ID: 'localhost', AGENTS_ENABLED: 'true' },
  });
  off = await startTunnus({ schema: 'tunnus_passkeys_pages_off_test' });
  zero = await startTunnus({
    schema: 'tunnus_passkeys_pages_zero_test',
    hostname: 'localhost',
    env: { PASSKEYS_ENABLED: 'true', PASSKEY_RP_ID: 'localhost', PASSKEY_EMAIL_REVERIFY_DAYS: '0' },
  });
});

afterAll(async () => {
  await t?.close();
  await off?.close();
  await zero?.close();
});

let seq = 0;

/**
 * A person with a display name, made directly in the database.
 * @param {Harness} h
 * @param {string} [label]
 */
async function person(h, label = 'pk') {
  const email = `${label}-${++seq}@example.org`;
  const id = await createUser(h.pool, email, [], 'Test Person');
  // A confirmed address, so a passkey sign-in does not ask for an emailed code.
  await h.pool.query('UPDATE users SET last_email_verified_at = now() WHERE id = $1', [id]);
  return { id, email };
}

/** A new software authenticator for the test origin of `h`. */
const authFor = (/** @type {Harness} */ h) =>
  createAuthenticator({ rpId: 'localhost', origin: h.origin });

/**
 * Add a passkey for `user` through the core functions (the HTTP path is tested below).
 * @param {Harness} h
 * @param {{ id: string, email: string }} user
 * @param {{ name?: string, auth?: ReturnType<typeof authFor> }} [opts]
 */
async function enroll(h, user, { name = 'My phone', auth = authFor(h) } = {}) {
  const binding = `reg-${randomUUID()}`;
  const displayName = 'Test Person';
  const opts = await passkeys.registrationOptions(h.pool, h.config, {
    binding,
    user: { id: user.id, email: user.email, displayName },
  });
  if (!opts.ok) throw new Error(`registration refused: ${opts.reason}`);
  const result = await passkeys.verifyRegistration(h.pool, h.config, {
    binding,
    user: { id: user.id, email: user.email, displayName },
    response: auth.register(opts.options),
    name,
  });
  if (!result.ok) throw new Error(`registration failed: ${result.reason}`);
  return { auth, passkeyId: result.passkeyId };
}

/** @param {Harness} h @param {string} sql @param {unknown[]} [params] */
const rows = async (h, sql, params = []) => (await h.pool.query(sql, params)).rows;

/** The `/interaction/<uid>` path of a page body, or undefined. */
const interactionPath = (/** @type {Harness} */ h, /** @type {string} */ body) =>
  h.interactionPath(body);

/** The CSRF token of a page body. */
const csrfOf = (/** @type {string} */ body) =>
  /name="csrf" value="([^"]+)"|data-csrf="([^"]+)"/.exec(body)?.slice(1).find(Boolean);

/** Follow a consent page when one comes after the sign-in. */
async function consentIfAsked(
  /** @type {Harness} */ h,
  /** @type {ReturnType<typeof browser>} */ b,
  /** @type {any} */ done,
) {
  if (done.finalUrl.startsWith(REDIRECT) || !done.body.includes('/confirm"')) return done;
  const next = /** @type {string} */ (interactionPath(h, done.body));
  return b.post(`${h.origin}${next}/confirm`, {});
}

/**
 * Start an authorization request and answer the email page with a passkey, through the browser.
 * @param {Harness} h
 * @param {ReturnType<typeof browser>} b
 * @param {ReturnType<typeof authFor>} auth
 * @param {{ overrides?: Record<string, any>, extra?: Record<string, string> }} [opts]
 */
async function passkeySignInThroughOidc(h, b, auth, { overrides, extra } = {}) {
  const { page } = await h.startAuth(b, extra);
  const path = /** @type {string} */ (interactionPath(h, page.body));
  const options = JSON.parse(
    (await b.go(`${h.origin}${path}/passkey/options`, { method: 'POST' })).body,
  );
  const response = auth.get(options, overrides);
  const done = await b.post(`${h.origin}${path}/passkey`, { response: JSON.stringify(response) });
  return { done: await consentIfAsked(h, b, done), path, page };
}

/**
 * Sign a person in to /account with an emailed code.
 * @param {Harness} h
 * @param {string} email
 */
async function accountSignInByCode(h, email) {
  const b = browser('en');
  const before = h.mails.length;
  await b.post(`${h.issuer}/account/login`, { email });
  await vi.waitFor(() => expect(h.mails.length).toBeGreaterThan(before));
  await b.post(`${h.issuer}/account/login/code`, {
    code: /** @type {any} */ (h.mails.at(-1)).code,
  });
  return b;
}

/**
 * Sign a person in through the OIDC flow with their enrolled passkey: the browser is then signed in
 * to the account pages too, but not fresh for passkey changes.
 * @param {Harness} h
 * @param {ReturnType<typeof authFor>} auth the authenticator the person enrolled
 */
async function oidcSignedIn(h, auth) {
  const b = browser('en');
  const { done } = await passkeySignInThroughOidc(h, b, auth);
  expect(done.finalUrl.startsWith(REDIRECT), 'OIDC passkey sign-in reaches the relying party').toBe(
    true,
  );
  return b;
}

/** The account's CSRF token, read from the passkey page (or the account page). */
async function accountCsrf(/** @type {Harness} */ h, /** @type {ReturnType<typeof browser>} */ b) {
  const { body } = await b.go(`${h.issuer}/account`);
  const token = csrfOf(body);
  if (!token) throw new Error('no csrf token on the account page');
  return token;
}

/**
 * A POST as a browser sends it, with optional extra headers.
 * @param {ReturnType<typeof browser>} b
 * @param {string} url
 * @param {Record<string, string>} data
 * @param {Record<string, string>} [headers]
 */
const postForm = (b, url, data, headers = {}) =>
  b.go(url, {
    method: 'POST',
    headers: { 'content-type': FORM, ...headers },
    body: new URLSearchParams(data),
  });

/**
 * The cookie an agent's own session would carry.
 * @param {Harness} h
 * @param {string} userId
 */
function agentSessionCookie(h, userId) {
  const data = { userId, sid: 'agent-session', exp: Date.now() + 60 * 60 * 1000 };
  const sealed = encryptWithKey(
    JSON.stringify(data),
    deriveSubkey(h.config.keyEncryptionSecret, 'account-session'),
  );
  return `tunnus_account=${encodeURIComponent(sealed)}`;
}

describe('passkey sign-in on the sign-in page', () => {
  it('signs in through the OIDC flow with a passkey, and no mail is sent', async () => {
    const user = await person(t, 'oidc');
    const { auth } = await enroll(t, user);
    const before = t.mails.length;
    const b = browser('en');
    const { done, page } = await passkeySignInThroughOidc(t, b, auth);
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
    expect(t.mails.length).toBe(before);
    expect(page.body).toContain(tr('en', 'passkey_signin'));
    expect(page.body).toContain('data-passkey="get"');
    expect(page.body).toContain(`${t.issuer}/passkeys.js`);
  });

  it('keeps working with prompt=login', async () => {
    const user = await person(t, 'prompt');
    const { auth } = await enroll(t, user);
    const { done } = await passkeySignInThroughOidc(t, browser('en'), auth, {
      extra: { prompt: 'login' },
    });
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
  });

  it('refuses a challenge taken from another browser interaction', async () => {
    const user = await person(t, 'cross');
    const { auth } = await enroll(t, user);
    const first = browser('en');
    const second = browser('en');
    const { page: pageOne } = await t.startAuth(first);
    const pathOne = /** @type {string} */ (interactionPath(t, pageOne.body));
    const { page: pageTwo } = await t.startAuth(second);
    const pathTwo = /** @type {string} */ (interactionPath(t, pageTwo.body));
    const options = JSON.parse(
      (await first.go(`${t.origin}${pathOne}/passkey/options`, { method: 'POST' })).body,
    );
    const response = auth.get(options);
    const refused = await second.post(`${t.origin}${pathTwo}/passkey`, {
      response: JSON.stringify(response),
    });
    expect(refused.res.status).toBe(400);
    expect(refused.body).toContain(tr('en', 'passkey_failed'));
    expect(refused.finalUrl.startsWith(REDIRECT)).toBe(false);
  });

  it('refuses a wrong origin', async () => {
    const user = await person(t, 'origin');
    const { auth } = await enroll(t, user);
    const { done } = await passkeySignInThroughOidc(t, browser('en'), auth, {
      overrides: { origin: 'https://evil.example' },
    });
    expect(done.res.status).toBe(400);
    expect(done.body).toContain(tr('en', 'passkey_failed'));
  });

  it('answers a disabled account with the same text as an unknown passkey', async () => {
    const user = await person(t, 'disabled');
    const { auth } = await enroll(t, user);
    await t.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [user.id]);
    const disabled = await passkeySignInThroughOidc(t, browser('en'), auth);
    const unknown = await passkeySignInThroughOidc(t, browser('en'), authFor(t));
    expect(disabled.done.finalUrl.startsWith(REDIRECT)).toBe(false);
    expect(disabled.done.res.status).toBe(400);
    expect(unknown.done.res.status).toBe(400);
    const text = (/** @type {string} */ body) =>
      /<p class="err" role="alert">([^<]*)<\/p>/.exec(body)?.[1];
    expect(text(disabled.done.body)).toBe(text(unknown.done.body));
    expect(text(disabled.done.body)).toBe(tr('en', 'passkey_failed'));
    await t.pool.query("UPDATE users SET status = 'active' WHERE id = $1", [user.id]);
  });

  it('asks for one emailed code when the address was confirmed long ago, then signs in', async () => {
    const user = await person(t, 'stale');
    const { auth } = await enroll(t, user);
    await t.pool.query(
      "UPDATE users SET last_email_verified_at = now() - interval '91 days' WHERE id = $1",
      [user.id],
    );
    const before = t.mails.length;
    const b = browser('en');
    const { done, path } = await passkeySignInThroughOidc(t, b, auth);
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(false);
    expect(done.body).toContain(tr('en', 'passkey_reverify_prompt'));
    await vi.waitFor(() => expect(t.mails.length).toBe(before + 1));

    const signed = await b.post(`${t.origin}${path}/code`, {
      code: /** @type {any} */ (t.mails.at(-1)).code,
    });
    expect(signed.finalUrl.startsWith(REDIRECT)).toBe(true);
    const verified = await rows(t, 'SELECT last_email_verified_at FROM users WHERE id = $1', [
      user.id,
    ]);
    expect(Date.now() - new Date(verified[0].last_email_verified_at).getTime()).toBeLessThan(
      60_000,
    );
  });

  it('signs in straight away when the address was confirmed recently', async () => {
    const user = await person(t, 'recent');
    const { auth } = await enroll(t, user);
    await t.pool.query('UPDATE users SET last_email_verified_at = now() WHERE id = $1', [user.id]);
    const before = t.mails.length;
    const { done } = await passkeySignInThroughOidc(t, browser('en'), auth);
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
    expect(t.mails.length).toBe(before);
  });

  it('signs in straight away with the email check turned off (0 days)', async () => {
    const user = await person(zero, 'zero');
    const { auth } = await enroll(zero, user);
    await zero.pool.query(
      "UPDATE users SET last_email_verified_at = now() - interval '5 years' WHERE id = $1",
      [user.id],
    );
    const before = zero.mails.length;
    const { done } = await passkeySignInThroughOidc(zero, browser('en'), auth);
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
    expect(zero.mails.length).toBe(before);
  });

  it('asks no TOTP code after a passkey, also for a person with TOTP on', async () => {
    const user = await person(t, 'totp');
    const { auth } = await enroll(t, user);
    await t.pool.query(
      'UPDATE users SET totp_enabled_at = now(), last_email_verified_at = now() WHERE id = $1',
      [user.id],
    );
    const { done } = await passkeySignInThroughOidc(t, browser('en'), auth);
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
    expect(done.body).not.toContain('name="code"');
  });
});

describe('passkey sign-in on the account login page', () => {
  it('signs in to the account with a passkey, and the passkey page is then fresh', async () => {
    const user = await person(t, 'acctsignin');
    const { auth } = await enroll(t, user);
    const b = browser('en');
    const { body } = await b.go(`${t.issuer}/account`);
    expect(body).toContain('data-passkey="get"');
    const options = JSON.parse(
      (await b.go(`${t.issuer}/account/login/passkey/options`, { method: 'POST' })).body,
    );
    const done = await postForm(b, `${t.issuer}/account/login/passkey`, {
      response: JSON.stringify(auth.get(options)),
    });
    expect(done.finalUrl).toBe(`${t.issuer}/account`);
    expect(done.body).toContain(tr('en', 'passkeys_title'));
    const page = await b.go(`${t.issuer}/account/passkeys`);
    expect(page.body).toContain('data-passkey="create"');
  });

  it('shows the failure text on the account login page, and does not sign in', async () => {
    const b = browser('en');
    await b.go(`${t.issuer}/account`);
    const options = JSON.parse(
      (await b.go(`${t.issuer}/account/login/passkey/options`, { method: 'POST' })).body,
    );
    const failed = await postForm(b, `${t.issuer}/account/login/passkey`, {
      response: JSON.stringify(authFor(t).get(options)),
    });
    expect(failed.res.status).toBe(400);
    expect(failed.body).toContain(tr('en', 'passkey_failed'));
    const account = await b.go(`${t.issuer}/account/passkeys`);
    expect(account.finalUrl).toContain('/account');
    expect(account.body).not.toContain('data-passkey="create"');
  });
});

describe('the passkey page', () => {
  it('adds, renames and removes a passkey after an emailed code, with notices and audit entries', async () => {
    const user = await person(t, 'manage');
    const b = await accountSignInByCode(t, user.email);
    const page = await b.go(`${t.issuer}/account/passkeys`);
    expect(page.body).toContain('data-passkey="create"');
    const csrf = csrfOf(page.body);
    expect(csrf).toBeTruthy();

    const options = JSON.parse(
      (
        await b.go(`${t.issuer}/account/passkeys/options`, {
          method: 'POST',
          headers: { 'X-CSRF-Token': /** @type {string} */ (csrf) },
        })
      ).body,
    );
    const auth = authFor(t);
    const added = await postForm(b, `${t.issuer}/account/passkeys`, {
      response: JSON.stringify(auth.register(options)),
      csrf: /** @type {string} */ (csrf),
      name: 'Kitchen tablet',
    });
    expect(added.finalUrl).toContain('notice=passkeys_notice_added');
    expect(added.body).toContain(tr('en', 'passkeys_notice_added'));
    expect(added.body).toContain('Kitchen tablet');
    const [row] = await rows(t, 'SELECT id, name FROM passkeys WHERE user_id = $1', [user.id]);
    expect(row.name).toBe('Kitchen tablet');
    await vi.waitFor(() =>
      expect(t.mails.some((m) => m.to === user.email && m.text === 'passkey added')).toBe(true),
    );
    expect(
      (
        await rows(
          t,
          "SELECT 1 FROM audit_events WHERE action = 'account_passkey_added' AND target_id = $1",
          [user.id],
        )
      ).length,
    ).toBe(1);

    const renamed = await postForm(b, `${t.issuer}/account/passkeys/${row.id}/rename`, {
      csrf: /** @type {string} */ (csrf),
      name: 'Tablet',
    });
    expect(renamed.finalUrl).toContain('notice=passkeys_notice_renamed');
    expect((await rows(t, 'SELECT name FROM passkeys WHERE id = $1', [row.id]))[0].name).toBe(
      'Tablet',
    );

    const removed = await postForm(b, `${t.issuer}/account/passkeys/${row.id}/remove`, {
      csrf: /** @type {string} */ (csrf),
    });
    expect(removed.finalUrl).toContain('notice=passkeys_notice_removed');
    expect(await rows(t, 'SELECT 1 FROM passkeys WHERE id = $1', [row.id])).toHaveLength(0);
    await vi.waitFor(() =>
      expect(t.mails.some((m) => m.to === user.email && m.text === 'passkey removed')).toBe(true),
    );
    const actions = (
      await rows(t, 'SELECT action FROM audit_events WHERE target_id = $1', [user.id])
    ).map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'account_passkey_added',
        'account_passkey_renamed',
        'account_passkey_removed',
      ]),
    );
  });

  it('lists passkeys with the other-domain note for a passkey of another RP ID', async () => {
    const user = await person(t, 'domain');
    await enroll(t, user, { name: 'Old' });
    await t.pool.query("UPDATE passkeys SET rp_id = 'other.example.org' WHERE user_id = $1", [
      user.id,
    ]);
    const b = await accountSignInByCode(t, user.email);
    const page = await b.go(`${t.issuer}/account/passkeys`);
    expect(page.body).toContain(tr('en', 'passkeys_other_domain'));
  });

  it('shows no forms and refuses every change when the browser is not fresh', async () => {
    const user = await person(t, 'stalebrowser');
    const { auth, passkeyId } = await enroll(t, user, { name: 'Keep me' });
    const b = await oidcSignedIn(t, auth);
    const page = await b.go(`${t.issuer}/account/passkeys`);
    expect(page.body).not.toContain('data-passkey="create"');
    expect(page.body).toContain(tr('en', 'passkeys_verify_first'));
    const csrf = /** @type {string} */ (csrfOf(page.body));
    expect(csrf).toBeTruthy();

    const options = await b.go(`${t.issuer}/account/passkeys/options`, {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrf },
    });
    expect(options.res.status).toBe(403);
    expect(JSON.parse(options.body)).toEqual({ error: 'verify_first' });

    const added = await postForm(b, `${t.issuer}/account/passkeys`, {
      response: '{}',
      csrf,
      name: 'Sneaky',
    });
    expect(added.finalUrl).toBe(`${t.issuer}/account/passkeys`);
    const renamed = await postForm(b, `${t.issuer}/account/passkeys/${passkeyId}/rename`, {
      csrf,
      name: 'Renamed',
    });
    expect(renamed.finalUrl).toBe(`${t.issuer}/account/passkeys`);
    const removed = await postForm(b, `${t.issuer}/account/passkeys/${passkeyId}/remove`, {
      csrf,
    });
    expect(removed.finalUrl).toBe(`${t.issuer}/account/passkeys`);

    const after = await rows(t, 'SELECT name FROM passkeys WHERE user_id = $1', [user.id]);
    expect(after.map((r) => r.name)).toEqual(['Keep me']);
  });

  it('does not treat another browser fresh proof as this browser fresh proof', async () => {
    const user = await person(t, 'otherbrowser');
    const { auth } = await enroll(t, user);
    // Browser A signs in with an emailed code, so the person's address is recently confirmed.
    await accountSignInByCode(t, user.email);
    // Browser B signed in through OIDC only: not fresh here.
    const b = await oidcSignedIn(t, auth);
    const page = await b.go(`${t.issuer}/account/passkeys`);
    expect(page.body).not.toContain('data-passkey="create"');
  });

  it('returns to the passkey page after a code sent from it', async () => {
    const user = await person(t, 'verifyemail');
    const { auth } = await enroll(t, user);
    const b = await oidcSignedIn(t, auth);
    const csrf = await accountCsrf(t, b);
    const before = t.mails.length;
    await postForm(b, `${t.issuer}/account/verify`, { csrf, next: 'passkeys' });
    await vi.waitFor(() => expect(t.mails.length).toBeGreaterThan(before));
    const done = await postForm(b, `${t.issuer}/account/verify/code`, {
      code: /** @type {any} */ (t.mails.at(-1)).code,
    });
    expect(done.finalUrl).toBe(`${t.issuer}/account/passkeys`);
    expect(done.body).toContain('data-passkey="create"');
  });

  it('ignores any other next value after a code', async () => {
    const user = await person(t, 'nextother');
    const { auth } = await enroll(t, user);
    const b = await oidcSignedIn(t, auth);
    const csrf = await accountCsrf(t, b);
    const before = t.mails.length;
    await postForm(b, `${t.issuer}/account/verify`, { csrf, next: 'https://evil.example' });
    await vi.waitFor(() => expect(t.mails.length).toBeGreaterThan(before));
    const done = await postForm(b, `${t.issuer}/account/verify/code`, {
      code: /** @type {any} */ (t.mails.at(-1)).code,
    });
    expect(done.finalUrl).toBe(`${t.issuer}/account`);
  });

  it('verifies with a passkey and becomes fresh', async () => {
    const user = await person(t, 'verifypk');
    const { auth } = await enroll(t, user);
    const b = await oidcSignedIn(t, auth);
    const csrf = await accountCsrf(t, b);
    const options = JSON.parse(
      (
        await b.go(`${t.issuer}/account/passkeys/verify/options`, {
          method: 'POST',
          headers: { 'X-CSRF-Token': csrf },
        })
      ).body,
    );
    const done = await postForm(b, `${t.issuer}/account/passkeys/verify`, {
      response: JSON.stringify(auth.get(options)),
      csrf,
    });
    expect(done.finalUrl).toBe(`${t.issuer}/account/passkeys`);
    expect(done.body).toContain('data-passkey="create"');
  });

  it('refuses a passkey of another person for verification', async () => {
    const owner = await person(t, 'victim');
    await enroll(t, owner);
    const other = await person(t, 'attacker');
    const { auth: otherAuth } = await enroll(t, other);
    const b = await oidcSignedIn(t, otherAuth);
    const csrf = await accountCsrf(t, b);
    const options = JSON.parse(
      (
        await b.go(`${t.issuer}/account/passkeys/verify/options`, {
          method: 'POST',
          headers: { 'X-CSRF-Token': csrf },
        })
      ).body,
    );
    // The answer comes from the owner's passkey, which the person does not hold.
    const ownerAuth = authFor(t);
    await enroll(t, owner, { auth: ownerAuth, name: 'Owner only' });
    const done = await postForm(b, `${t.issuer}/account/passkeys/verify`, {
      response: JSON.stringify(ownerAuth.get(options)),
      csrf,
    });
    expect(done.finalUrl).toContain('error=passkey_failed');
    const page = await b.go(`${t.issuer}/account/passkeys`);
    expect(page.body).not.toContain('data-passkey="create"');
  });

  it('cannot rename or remove another person passkey', async () => {
    const owner = await person(t, 'owned');
    const { passkeyId } = await enroll(t, owner, { name: 'Theirs' });
    const intruder = await person(t, 'intruder');
    const b = await accountSignInByCode(t, intruder.email);
    const csrf = await accountCsrf(t, b);
    await postForm(b, `${t.issuer}/account/passkeys/${passkeyId}/rename`, { csrf, name: 'Mine' });
    await postForm(b, `${t.issuer}/account/passkeys/${passkeyId}/remove`, { csrf });
    const [row] = await rows(t, 'SELECT name FROM passkeys WHERE id = $1', [passkeyId]);
    expect(row.name).toBe('Theirs');
  });

  it('refuses a missing or wrong CSRF token and a cross-site request', async () => {
    const user = await person(t, 'csrf');
    const { passkeyId } = await enroll(t, user, { name: 'Guarded' });
    const b = await accountSignInByCode(t, user.email);
    const csrf = await accountCsrf(t, b);
    const url = `${t.issuer}/account/passkeys/${passkeyId}/rename`;

    const missing = await postForm(b, url, { name: 'X' });
    expect(missing.res.status).toBe(403);
    const wrong = await postForm(b, url, { name: 'X', csrf: 'nope' });
    expect(wrong.res.status).toBe(403);
    const crossSite = await postForm(
      b,
      url,
      { name: 'X', csrf },
      { 'sec-fetch-site': 'cross-site' },
    );
    expect(crossSite.res.status).toBe(403);
    const optionsNoToken = await b.go(`${t.issuer}/account/passkeys/options`, { method: 'POST' });
    expect(optionsNoToken.res.status).toBe(403);
    const optionsCross = await b.go(`${t.issuer}/account/passkeys/options`, {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrf, 'sec-fetch-site': 'cross-site' },
    });
    expect(optionsCross.res.status).toBe(403);

    const [row] = await rows(t, 'SELECT name FROM passkeys WHERE id = $1', [passkeyId]);
    expect(row.name).toBe('Guarded');
  });

  it('gives an agent session the managed page and refuses its changes', async () => {
    const owner = await person(t, 'agentowner');
    const agent = await createAgent({ pool: t.pool, config: t.config }, owner.id, 'Helper', {
      groups: [],
    });
    const cookie = agentSessionCookie(t, agent.id);
    const got = await fetch(`${t.issuer}/account/passkeys`, { headers: { cookie } });
    expect(got.status).toBe(403);
    const posted = await fetch(`${t.issuer}/account/passkeys/options`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': 'x' },
    });
    expect(posted.status).toBe(403);
  });

  it('shows the list, but not the forms, on the first visit without any proof', async () => {
    const user = await person(t, 'firstvisit');
    const { auth } = await enroll(t, user);
    const b = await oidcSignedIn(t, auth);
    const page = await b.go(`${t.issuer}/account/passkeys`);
    expect(page.body).toContain('My phone');
    expect(page.body).toContain('<ul class="pk-list">');
    expect(page.body).toContain('<li class="pk-item"><strong>My phone</strong>');
    expect(page.body).not.toContain('<table');
    expect(page.body).not.toContain(tr('en', 'passkeys_none'));
    expect(page.body).toContain(tr('en', 'passkeys_verify_first'));
    expect(page.body).not.toContain('data-passkey="create"');
  });

  it('gives the account page one passkeys row with the count', async () => {
    const user = await person(t, 'row');
    await enroll(t, user);
    const b = await accountSignInByCode(t, user.email);
    const { body } = await b.go(`${t.issuer}/account`);
    expect(body).toContain(tr('en', 'passkeys_title'));
    expect(body).toContain(tr('en', 'passkeys_manage'));
  });
});

describe('the passkey script and its content security policy', () => {
  it('serves the script as JavaScript, and the sign-in page allows exactly that script', async () => {
    const script = await fetch(`${t.issuer}/passkeys.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toContain('application/javascript');
    expect(script.headers.get('cache-control')).toBe('no-cache');

    const { res, body } = await browser('en').go(`${t.issuer}/account`);
    expect(res.status).toBe(200);
    expect(body).toContain('passkey');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain(`script-src ${t.issuer}/passkeys.js`);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });

  it('gives the sign-in page and the passkey page the strict policy, without inline scripts', async () => {
    const b = browser('en');
    const { page } = await t.startAuth(b);
    const csp = page.res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain(`script-src ${t.issuer}/passkeys.js`);
    expect(csp).toContain(`connect-src ${t.issuer}/interaction/`);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toContain("'self'");

    const user = await person(t, 'csp');
    const { auth } = await enroll(t, user);
    const signed = await oidcSignedIn(t, auth);
    const passkeyPage = await signed.go(`${t.issuer}/account/passkeys`);
    const pageCsp = passkeyPage.res.headers.get('content-security-policy') ?? '';
    expect(pageCsp).toContain(`script-src ${t.issuer}/passkeys.js`);
    expect(pageCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });
});

describe('with the feature off', () => {
  it('shows no passkey button, no script tag, and the unchanged policy', async () => {
    const b = browser('en');
    const { page } = await off.startAuth(b);
    expect(page.body).not.toContain('passkey');
    expect(page.body).not.toContain('passkeys.js');
    expect(page.res.headers.get('content-security-policy')).toBe(PAGE_CSP_OFF);
  });

  it('answers every new route 404 or redirects the page, and does not serve the script', async () => {
    const b = browser('en');
    const { page } = await off.startAuth(b);
    const path = /** @type {string} */ (interactionPath(off, page.body));
    expect(
      (await b.go(`${off.origin}${path}/passkey/options`, { method: 'POST' })).res.status,
    ).toBe(404);
    expect((await b.go(`${off.origin}${path}/passkey`, { method: 'POST' })).res.status).toBe(404);
    expect((await fetch(`${off.issuer}/passkeys.js`)).status).toBe(404);
    expect(
      (await fetch(`${off.issuer}/account/login/passkey/options`, { method: 'POST' })).status,
    ).toBe(404);
    expect((await fetch(`${off.issuer}/account/passkeys/options`, { method: 'POST' })).status).toBe(
      404,
    );
    const account = await fetch(`${off.issuer}/account/passkeys`, { redirect: 'manual' });
    expect(account.status).toBe(302);
    expect(account.headers.get('location')).toMatch(/\/account$/);
  });

  it('keeps the account login page and the account page without passkey text', async () => {
    const { body, res } = await browser('en').go(`${off.issuer}/account`);
    expect(res.status).toBe(200);
    expect(body).not.toContain('passkey');
    expect(res.headers.get('content-security-policy')).toContain(
      "script-src 'unsafe-inline' 'self'",
    );
  });
});

describe('translations', () => {
  const keys = [
    'passkey_signin',
    'passkey_failed',
    'passkey_cancelled',
    'passkey_busy',
    'passkey_exists',
    'passkey_reverify_prompt',
    'passkeys_title',
    'passkeys_manage',
    'passkeys_help',
    'passkeys_none',
    'passkeys_created',
    'passkeys_last_used',
    'passkeys_never',
    'passkeys_name',
    'passkeys_name_placeholder',
    'passkeys_add',
    'passkeys_rename',
    'passkeys_remove',
    'passkeys_remove_note',
    'passkeys_other_domain',
    'passkeys_limit',
    'passkeys_unsupported',
    'passkeys_verify_first',
    'passkeys_verify_passkey',
    'passkeys_notice_added',
    'passkeys_notice_renamed',
    'passkeys_notice_removed',
    'passkeys_err_add',
    'passkeys_back',
    'privacy_passkeys',
    'mail_passkey_added_subject',
    'mail_passkey_removed_subject',
    'mail_passkey_added_body',
    'mail_passkey_removed_body',
  ];
  it.each(LOCALES)('has every passkey text in %s', (locale) => {
    for (const key of keys) {
      expect(tr(locale, key), `${locale}.${key}`).not.toBe(key);
    }
  });
});
