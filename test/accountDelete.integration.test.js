import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_EMAIL_SUFFIX } from '../src/agentRules.js';
import * as passkeys from '../src/passkeys.js';
import { createSubscription } from '../src/subjects/events.js';
import { csrfToken, seal } from '../src/web/sealed.js';
import { createAuthenticator } from './helpers/authenticator.js';
import { browser, startTunnus } from './helpers/harness.js';

/**
 * Deleting your own account and the privacy notice for invited accounts (docs/invitations-plan.md,
 * phase 5), end to end over HTTP. Sessions are made with the same sealed cookies the sign-in writes,
 * so each test states its own proof: a fresh browser, or none. Also the session boundary of a
 * recovery (sessions_valid_from), which compares the cookie's issue time with the app clock.
 */

const FORM = 'application/x-www-form-urlencoded';

/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let t;
/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let off;

beforeAll(async () => {
  t = await startTunnus({
    schema: 'tunnus_account_delete_it',
    hostname: 'localhost',
    env: {
      PASSKEYS_ENABLED: 'true',
      PASSKEY_RP_ID: 'localhost',
      INVITES_ENABLED: 'true',
      INVITE_GROUPS: 'leaders',
      CONTROLLER_NAME: 'Example Organisation',
      CONTROLLER_CONTACT: 'privacy@example.org',
      TRUST_PROXY: 'true',
    },
  });
  off = await startTunnus({
    schema: 'tunnus_account_delete_off_it',
    hostname: 'localhost',
    env: { PASSKEYS_ENABLED: 'true', PASSKEY_RP_ID: 'localhost' },
  });
  await createSubscription(t.pool, t.config.keyEncryptionSecret, {
    clientId: 'rp',
    url: 'https://subscriber.example.org/hook',
    events: ['user.deleted'],
  });
  await t.pool.query(
    `INSERT INTO groups (name, description, invitable) VALUES ('admin', 'Admins', false)
     ON CONFLICT (name) DO NOTHING`,
  );
});

afterAll(async () => {
  await t?.close();
  await off?.close();
});

beforeEach(async () => {
  await t.pool.query(
    'TRUNCATE users, oidc_payloads, email_codes, audit_events, subject_event_outbox CASCADE',
  );
});

let seq = 0;

/**
 * A person in the database. Invited people have no address; the others have one.
 * @param {{ invited?: boolean, admin?: boolean, groups?: string[], pending?: boolean, name?: string, lastLoginAt?: Date | null, address?: boolean }} [o]
 */
async function person(o = {}) {
  const invited = o.invited ?? true;
  const withAddress = o.address ?? !invited;
  const email = withAddress ? `person-${++seq}@example.org` : null;
  const pending = o.pending ?? false;
  const { rows } = await t.pool.query(
    `INSERT INTO users (email, display_name, status, is_admin, joined_by_invite, pending_approval,
                        last_login_at, last_email_verified_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     RETURNING id`,
    [
      email,
      o.name ?? `Person ${++seq}`,
      pending ? 'disabled' : 'active',
      o.admin ?? false,
      invited,
      pending,
      o.lastLoginAt === undefined ? new Date() : o.lastLoginAt,
    ],
  );
  const id = /** @type {string} */ (rows[0].id);
  for (const g of o.groups ?? []) {
    await t.pool.query(
      `INSERT INTO user_groups (user_id, group_id) VALUES ($1, (SELECT id FROM groups WHERE name = $2))`,
      [id, g],
    );
  }
  return id;
}

/**
 * A browser's cookies for a person's account pages. `fresh` adds the proof of a sign-in just now.
 * @param {string} id
 * @param {{ fresh?: boolean, instance?: Awaited<ReturnType<typeof startTunnus>> }} [o]
 */
function sessionOf(id, o = {}) {
  const instance = o.instance ?? t;
  const sid = `sid-${randomUUID()}`;
  const account = seal(instance.config.keyEncryptionSecret, 'account-session', {
    userId: id,
    sid,
    exp: Date.now() + 60 * 60 * 1000,
  });
  const parts = [`tunnus_account=${account}`];
  if (o.fresh !== false) {
    parts.push(
      `tunnus_acct_fresh=${seal(instance.config.keyEncryptionSecret, 'account-fresh', {
        userId: id,
        exp: Date.now() + 10 * 60 * 1000,
      })}`,
    );
  }
  return {
    sid,
    cookie: parts.join('; '),
    csrf: csrfToken(instance.config.keyEncryptionSecret, sid),
  };
}

/**
 * @param {string} path
 * @param {{ method?: string, cookie?: string, body?: Record<string, string>, headers?: Record<string, string> }} [o]
 */
const call = (path, o = {}) =>
  fetch(`${t.issuer}${path}`, {
    method: o.method ?? 'GET',
    redirect: 'manual',
    headers: {
      'accept-language': 'en',
      ...(o.cookie ? { cookie: o.cookie } : {}),
      ...(o.body ? { 'content-type': FORM } : {}),
      ...o.headers,
    },
    body: o.body ? new URLSearchParams(o.body) : undefined,
  });

/** @param {string} id */
async function exists(id) {
  const { rows } = await t.pool.query('SELECT 1 FROM users WHERE id = $1', [id]);
  return rows.length === 1;
}

describe('the link and the page', () => {
  it('an invited person sees the link on the account page', async () => {
    const id = await person({ invited: true });
    const s = sessionOf(id);
    const body = await (await call('/account', { cookie: s.cookie })).text();
    expect(body).toContain('/account/delete');
    expect(body).toContain('Delete my account');
  });

  it('a person with an address who was not invited has no link and is sent back from the page', async () => {
    const id = await person({ invited: false });
    const s = sessionOf(id);
    const body = await (await call('/account', { cookie: s.cookie })).text();
    expect(body).not.toContain('/account/delete');
    const res = await call('/account/delete', { cookie: s.cookie });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/\/account$/);
  });

  it('an administrator, or a member of the group admin, is sent back and keeps the account', async () => {
    // An administrator has an address: the schema allows no address only for a plain invited person.
    const admin = await person({ invited: true, admin: true, address: true });
    const inAdminGroup = await person({ invited: true, groups: ['admin'] });
    for (const id of [admin, inAdminGroup]) {
      const s = sessionOf(id);
      const res = await call('/account/delete', { cookie: s.cookie });
      expect(res.headers.get('location')).toMatch(/\/account$/);
      const post = await call('/account/delete', {
        method: 'POST',
        cookie: s.cookie,
        body: { csrf: s.csrf, confirm: 'yes' },
      });
      expect(post.headers.get('location')).toMatch(/\/account$/);
      expect(await exists(id)).toBe(true);
    }
  });

  it('with a fresh proof the page shows the form; without one it shows the confirmation block', async () => {
    const id = await person({ invited: true });
    const fresh = await (await call('/account/delete', { cookie: sessionOf(id).cookie })).text();
    expect(fresh).toContain('name="confirm"');
    // No address: the proof is a passkey, so the page links to the passkey page.
    const stale = await (
      await call('/account/delete', { cookie: sessionOf(id, { fresh: false }).cookie })
    ).text();
    expect(stale).not.toContain('name="confirm"');
    expect(stale).toContain('/account/passkeys');
    // With an address: the emailed code comes back to this page.
    const withAddress = await person({ invited: true, address: true });
    const emailed = await (
      await call('/account/delete', { cookie: sessionOf(withAddress, { fresh: false }).cookie })
    ).text();
    expect(emailed).not.toContain('name="confirm"');
    expect(emailed).toContain('/account/verify');
    expect(emailed).toContain('name="next" value="delete"');
  });

  it('the page names the agents that go too', async () => {
    const id = await person({ invited: true });
    await t.pool.query(
      `INSERT INTO users (email, display_name, account_type, owner_user_id)
       VALUES ($1, 'Helper', 'agent', $2)`,
      [`agent-${randomUUID()}${AGENT_EMAIL_SUFFIX}`, id],
    );
    const body = await (await call('/account/delete', { cookie: sessionOf(id).cookie })).text();
    expect(body).toContain('Your agent accounts are deleted too. You have 1.');
  });
});

describe('refusals', () => {
  it('without a fresh proof nothing is deleted, however the form is sent', async () => {
    const id = await person({ invited: true });
    const s = sessionOf(id, { fresh: false });
    const res = await call('/account/delete', {
      method: 'POST',
      cookie: s.cookie,
      body: { csrf: s.csrf, confirm: 'yes' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('/account/passkeys');
    expect(await exists(id)).toBe(true);
  });

  it('without the ticked box it goes back with the error, and deletes nothing', async () => {
    const id = await person({ invited: true });
    const s = sessionOf(id);
    const res = await call('/account/delete', {
      method: 'POST',
      cookie: s.cookie,
      body: { csrf: s.csrf },
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/\/account\/delete\?error=delete_err_confirm$/);
    const page = await (
      await call('/account/delete?error=delete_err_confirm', { cookie: s.cookie })
    ).text();
    expect(page).toContain('Tick the box');
    expect(await exists(id)).toBe(true);
  });

  it('a wrong CSRF token is refused with 403 and deletes nothing', async () => {
    const id = await person({ invited: true });
    const s = sessionOf(id);
    const res = await call('/account/delete', {
      method: 'POST',
      cookie: s.cookie,
      body: { csrf: 'not-the-token', confirm: 'yes' },
    });
    expect(res.status).toBe(403);
    expect(await exists(id)).toBe(true);
  });

  it('a request from another site is refused with 403 and deletes nothing', async () => {
    const id = await person({ invited: true });
    const s = sessionOf(id);
    const res = await call('/account/delete', {
      method: 'POST',
      cookie: s.cookie,
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { csrf: s.csrf, confirm: 'yes' },
    });
    expect(res.status).toBe(403);
    expect(await exists(id)).toBe(true);
  });

  it('a person with an address who was not invited cannot delete the account from here', async () => {
    const id = await person({ invited: false });
    const s = sessionOf(id);
    const res = await call('/account/delete', {
      method: 'POST',
      cookie: s.cookie,
      body: { csrf: s.csrf, confirm: 'yes' },
    });
    expect(res.headers.get('location')).toMatch(/\/account$/);
    expect(await exists(id)).toBe(true);
  });
});

describe('deleting', () => {
  it('deletes the account, says so, and clears the sign-in cookies', async () => {
    const id = await person({ invited: true, name: 'Gone Soon' });
    const s = sessionOf(id);
    const res = await call('/account/delete', {
      method: 'POST',
      cookie: s.cookie,
      body: { csrf: s.csrf, confirm: 'yes' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Your account is deleted');
    expect(await exists(id)).toBe(false);
    const cleared = res.headers.getSetCookie().filter((c) => c.startsWith('tunnus_account=;'));
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toContain('Expires=Thu, 01 Jan 1970');
  });

  it('audits the id only, and queues user.deleted for the subscriber', async () => {
    const id = await person({ invited: true, name: 'Named Person' });
    const s = sessionOf(id);
    await call('/account/delete', {
      method: 'POST',
      cookie: s.cookie,
      body: { csrf: s.csrf, confirm: 'yes' },
    });
    const { rows: audit } = await t.pool.query(
      `SELECT action, target_id, details FROM audit_events WHERE action = 'user.deleted_self'`,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].target_id).toBe(id);
    expect(JSON.stringify(audit[0])).not.toContain('Named Person');
    const { rows: events } = await t.pool.query(
      `SELECT payload FROM subject_event_outbox WHERE event = 'user.deleted' AND payload->>'sub' = $1`,
      [id],
    );
    expect(events).toHaveLength(1);
    expect(events[0].payload.reason).toBe('admin');
  });

  it('takes the agents of the person with it', async () => {
    const id = await person({ invited: true });
    const { rows } = await t.pool.query(
      `INSERT INTO users (email, display_name, account_type, owner_user_id)
       VALUES ($1, 'Helper', 'agent', $2) RETURNING id`,
      [`agent-${randomUUID()}${AGENT_EMAIL_SUFFIX}`, id],
    );
    const agentId = rows[0].id;
    const s = sessionOf(id);
    await call('/account/delete', {
      method: 'POST',
      cookie: s.cookie,
      body: { csrf: s.csrf, confirm: 'yes' },
    });
    expect(await exists(id)).toBe(false);
    expect(await exists(agentId)).toBe(false);
  });

  it('a pending person may withdraw', async () => {
    const id = await person({ invited: true, pending: true });
    const s = sessionOf(id);
    const page = await call('/account/delete', { cookie: s.cookie });
    expect(page.status).toBe(200);
    const res = await call('/account/delete', {
      method: 'POST',
      cookie: s.cookie,
      body: { csrf: s.csrf, confirm: 'yes' },
    });
    expect(res.status).toBe(200);
    expect(await exists(id)).toBe(false);
  });
});

describe('the privacy notice', () => {
  it('shows the section on invited accounts while invitations are on', async () => {
    const body = await (await fetch(`${t.issuer}/privacy?lang=en`)).text();
    expect(body).toContain('Invited accounts');
    expect(body).toContain('Example Organisation');
    // Default settings: 365 days without a sign-in, deleted 30 days after that, a warning 30 days before.
    expect(body).toContain('disabled after 365 days without a sign-in');
    expect(body).toContain('deleted 30 days after that');
  });

  it('leaves the section out while invitations are off', async () => {
    const body = await (await fetch(`${off.issuer}/privacy?lang=en`)).text();
    expect(body).not.toContain('Invited accounts');
  });
});

describe('the session boundary of a recovery', () => {
  it('refuses a session cookie issued before sessions_valid_from and accepts one issued at or after it', async () => {
    const id = await person({ invited: true });
    const since = new Date(Date.now() + 60_000);
    await t.pool.query('UPDATE users SET sessions_valid_from = $2 WHERE id = $1', [id, since]);
    const sealedAt = (/** @type {Date} */ issued) =>
      seal(t.config.keyEncryptionSecret, 'account-session', {
        userId: id,
        sid: `sid-${randomUUID()}`,
        exp: issued.getTime() + 60 * 60 * 1000,
      });
    // Issued one millisecond before the recovery: refused.
    const old = await call('/account', {
      cookie: `tunnus_account=${sealedAt(new Date(since.getTime() - 1))}`,
    });
    expect(await old.text()).not.toContain('/account/logout"');
    // Issued at the recovery's own time, as the cookie a recovery writes: accepted.
    const fresh = await call('/account', { cookie: `tunnus_account=${sealedAt(since)}` });
    expect(await fresh.text()).toContain('/account/logout"');
  });
});

/**
 * A passkey for a person, registered through the core functions as the account page would.
 * @param {string} id
 * @param {string} displayName
 * @param {ReturnType<typeof createAuthenticator>} auth
 */
async function enrollPasskey(id, displayName, auth) {
  // The passkey call types the address as a string; an invited person has none.
  const who = { id, email: /** @type {any} */ (null), displayName };
  const binding = `reg-${randomUUID()}`;
  const opts = await passkeys.registrationOptions(t.pool, t.config, { binding, user: who });
  if (!opts.ok) throw new Error(`registration refused: ${opts.reason}`);
  const result = await passkeys.verifyRegistration(t.pool, t.config, {
    binding,
    user: who,
    response: auth.register(opts.options),
    name: 'My phone',
  });
  if (!result.ok) throw new Error(`registration failed: ${result.reason}`);
}

/**
 * Sign a new browser in to /account with the passkey. Returns the browser and where it ended.
 * @param {ReturnType<typeof createAuthenticator>} auth
 */
async function passkeySignIn(auth) {
  const b = browser('en');
  const options = JSON.parse(
    (await b.go(`${t.issuer}/account/login/passkey/options`, { method: 'POST' })).body,
  );
  const done = await b.go(`${t.issuer}/account/login/passkey`, {
    method: 'POST',
    headers: { 'content-type': FORM },
    body: new URLSearchParams({ response: JSON.stringify(auth.get(options)) }),
  });
  return { b, finalUrl: done.finalUrl };
}

describe('a pending person whose fresh proof has expired', () => {
  it('sees the sign-out text and button, and no link to the passkey page', async () => {
    const id = await person({ invited: true, pending: true });
    const res = await call('/account/delete', { cookie: sessionOf(id, { fresh: false }).cookie });
    const page = await res.text();
    expect(res.status).toBe(200);
    expect(page).toContain('Sign out and sign in again with your passkey');
    expect(page).toContain(`${t.config.basePath}/account/logout`);
    expect(page).not.toContain('/account/passkeys');
    expect(page).not.toContain('/account/verify');
    expect(page).not.toContain('name="confirm"');
  });

  it('signs out, signs in again with the passkey, and then deletes the account', async () => {
    const id = await person({ invited: true, pending: true, name: 'Waiting Person' });
    const auth = createAuthenticator({ rpId: 'localhost', origin: t.origin });
    await enrollPasskey(id, 'Waiting Person', auth);

    // The proof has expired: the browser holds the session cookie but no fresh proof.
    const stale = sessionOf(id, { fresh: false });
    const out = await call('/account/logout', {
      method: 'POST',
      cookie: stale.cookie,
      body: { csrf: stale.csrf },
    });
    expect(out.status).toBe(303);

    // Signing in again gives a new session and a fresh proof, so the form is offered.
    const { b, finalUrl } = await passkeySignIn(auth);
    expect(finalUrl.startsWith(`${t.issuer}/account`)).toBe(true);
    const form = await b.go(`${t.issuer}/account/delete`);
    expect(form.res.status).toBe(200);
    expect(form.body).toContain('name="confirm"');
    const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)?.[1];
    expect(csrf).toBeTruthy();

    const done = await b.go(`${t.issuer}/account/delete`, {
      method: 'POST',
      headers: { 'content-type': FORM },
      body: new URLSearchParams({ csrf: String(csrf), confirm: 'yes' }),
    });
    expect(done.body).toContain('Your account is deleted');
    expect(await exists(id)).toBe(false);
  });
});
