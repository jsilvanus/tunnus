import { randomUUID } from 'node:crypto';
import * as client from 'openid-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteInactiveInvitedUsers,
  disableInactiveInvitedUsers,
  warnInvitedUsers,
} from '../src/jobs/cleanup.js';
import { recordSignIn } from '../src/oidc/loginActivity.js';
import * as passkeys from '../src/passkeys.js';
import { createSubscription } from '../src/subjects/events.js';
import { seal } from '../src/web/sealed.js';
import { runCleanupToCompletion } from './helpers/cleanup.js';
import { createAuthenticator } from './helpers/authenticator.js';
import { browser, POST_LOGOUT, REDIRECT, signInThrough, startTunnus } from './helpers/harness.js';

/**
 * Retention of invited accounts (docs/invitations-plan.md, phase 5), end to end against the
 * database: the inactivity rule and its boundaries, the warning, the deletion, the rules that keep
 * other accounts out of it, the sign-ins that count as activity, and the leader's people page.
 * Times are fixed by NOW and passed to the cleanup functions; the database clock is used only where
 * the code uses it (for example reactivation's retention_from).
 */

const DAY = 86_400_000;
/** The fixed clock for every run in this file. */
const NOW = new Date('2026-11-17T03:00:00Z');
/** `days` before NOW, moved by `ms`. Negative `ms` is earlier. */
/** @param {number} days @param {number} [ms] */
const at = (days, ms = 0) => new Date(NOW.getTime() - days * DAY + ms);

/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let t;
/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let off;
/** @type {{ to: string, disableOn: Date }[]} */
let sent = [];
/** @type {Set<string>} */
let failing = new Set();

/** The mailer the cleanup gets: records invited warnings, and can refuse given addresses. */
const mailer = {
  async sendCode() {},
  async sendPasskeyNotice() {},
  async sendInactiveWarning() {},
  async sendInvitedInactiveWarning(/** @type {string} */ to, /** @type {Date} */ disableOn) {
    if (failing.has(to)) throw new Error(`refused ${to}`);
    sent.push({ to, disableOn });
  },
};

const silent = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * The config of `instance` with the invitation retention settings changed.
 * @param {Awaited<ReturnType<typeof startTunnus>>} instance
 * @param {{ inactive?: number, del?: number, warn?: number }} [o]
 */
const cfgOf = (instance, { inactive = 100, del = 30, warn = 30 } = {}) => ({
  ...instance.config,
  invites: { ...instance.config.invites, accountInactiveDays: inactive, accountDeleteDays: del },
  retention: { ...instance.config.retention, inactiveUserWarnDays: warn },
});
/** @param {{ inactive?: number, del?: number, warn?: number }} [o] */
const cfg = (o) => cfgOf(t, o);

/** @type {Awaited<ReturnType<typeof startTunnus>>['pool']} */
let pool;

beforeAll(async () => {
  t = await startTunnus({
    schema: 'tunnus_invited_retention_it',
    hostname: 'localhost',
    // The refresh grant is needed for the refresh-token test; the others don't mind it.
    clients: [
      {
        client_id: 'rp',
        client_secret: 'rp-secret',
        redirect_uris: [REDIRECT],
        post_logout_redirect_uris: [POST_LOGOUT],
        token_endpoint_auth_method: 'client_secret_post',
        grant_types: ['authorization_code', 'refresh_token'],
        first_party: true,
        always_include_groups: true,
      },
    ],
    env: {
      PASSKEYS_ENABLED: 'true',
      PASSKEY_RP_ID: 'localhost',
      INVITES_ENABLED: 'true',
      INVITE_GROUPS: 'leaders',
      TRUST_PROXY: 'true',
    },
  });
  off = await startTunnus({
    schema: 'tunnus_invited_retention_off_it',
    hostname: 'localhost',
    env: { PASSKEYS_ENABLED: 'true', PASSKEY_RP_ID: 'localhost' },
  });
  pool = t.pool;
  await createSubscription(t.pool, t.config.keyEncryptionSecret, {
    clientId: 'rp',
    url: 'https://subscriber.example.org/hook',
    events: ['user.disabled', 'user.deleted'],
  });
  for (const name of ['leaders', 'rota', 'admin']) {
    await t.pool.query(
      `INSERT INTO groups (name, description, invitable) VALUES ($1, $2, $3)
       ON CONFLICT (name) DO NOTHING`,
      [name, `About ${name}`, name === 'rota'],
    );
  }
});

afterAll(async () => {
  await t?.close();
  await off?.close();
});

beforeEach(async () => {
  sent = [];
  failing = new Set();
  await t.pool.query(
    'TRUNCATE users, oidc_payloads, email_codes, audit_events, subject_event_outbox CASCADE',
  );
});

let seq = 0;

/**
 * An invited person, made directly in the database with the given clock values.
 * @param {{ name?: string, email?: string | null, status?: string, isAdmin?: boolean, pending?: boolean,
 *   createdAt?: Date, lastLoginAt?: Date | null, retentionFrom?: Date | null, warnedAt?: Date | null,
 *   inactiveDisabledAt?: Date | null, groups?: string[], db?: typeof t.pool }} [o]
 */
async function invitee(o = {}) {
  const db = o.db ?? t.pool;
  const status =
    o.status ?? (o.pending ? 'disabled' : o.inactiveDisabledAt ? 'disabled' : 'active');
  const email = o.email === undefined ? null : o.email;
  const { rows } = await db.query(
    `INSERT INTO users (email, display_name, status, is_admin, joined_by_invite, pending_approval,
                        created_at, last_login_at, retention_from, inactive_warned_at,
                        inactive_disabled_at, disabled_at)
     VALUES ($1, $2, $3, $4, true, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id`,
    [
      email,
      o.name ?? `Invitee ${++seq}`,
      status,
      o.isAdmin ?? false,
      o.pending ?? false,
      o.createdAt ?? at(800),
      o.lastLoginAt === undefined ? at(800) : o.lastLoginAt,
      o.retentionFrom ?? null,
      o.warnedAt ?? null,
      o.inactiveDisabledAt ?? null,
      o.inactiveDisabledAt ?? null,
    ],
  );
  const id = /** @type {string} */ (rows[0].id);
  for (const g of o.groups ?? []) {
    await db.query(
      `INSERT INTO user_groups (user_id, group_id)
       VALUES ($1, (SELECT id FROM groups WHERE name = $2))`,
      [id, g],
    );
  }
  return id;
}

/** @param {string} id */
async function stateOf(id) {
  const { rows } = await t.pool.query(
    `SELECT status, inactive_disabled_at, disabled_at, activates_at, inactive_warned_at,
            retention_from, last_login_at
       FROM users WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/** @param {string} id */
const exists = async (id) => (await stateOf(id)) !== null;

/** @param {string} id @param {string} action */
async function auditRows(id, action) {
  const { rows } = await t.pool.query(
    'SELECT action, target_id, details FROM audit_events WHERE target_id = $1 AND action = $2',
    [id, action],
  );
  return rows;
}

/** @param {string} id @param {string} event */
async function outboxFor(id, event) {
  const { rows } = await t.pool.query(
    `SELECT payload FROM subject_event_outbox
      WHERE event = $1 AND payload->>'sub' = $2`,
    [event, id],
  );
  return rows.map((r) => r.payload);
}

describe('inactivity: disabling invited people', () => {
  it('disables after the inactivity period, and keeps a person who signed in one second later', async () => {
    const old = await invitee({ name: 'Old', lastLoginAt: at(100, -1000) });
    const recent = await invitee({ name: 'Recent', lastLoginAt: at(100, 1000) });
    const n = await disableInactiveInvitedUsers({
      pool,
      config: cfg({ inactive: 100 }),
      logger: silent,
      now: NOW,
    });
    expect(n).toBe(1);
    expect(await stateOf(old)).toMatchObject({ status: 'disabled', activates_at: null });
    expect((await stateOf(old)).inactive_disabled_at).toEqual(NOW);
    expect((await stateOf(recent)).status).toBe('active');
  });

  it('counts the reactivation as the start of a new period (retention_from)', async () => {
    const reactivated = await invitee({ lastLoginAt: at(400), retentionFrom: at(10) });
    const n = await disableInactiveInvitedUsers({
      pool,
      config: cfg({ inactive: 100 }),
      logger: silent,
      now: NOW,
    });
    expect(n).toBe(0);
    expect((await stateOf(reactivated)).status).toBe('active');
  });

  it('a reactivated account gets a full new period, and is disabled only after it', async () => {
    const id = await invitee({ lastLoginAt: at(400), retentionFrom: at(1) });
    // 50 days later the period from the reactivation has not run out yet.
    const later = new Date(NOW.getTime() + 50 * DAY);
    expect(
      await disableInactiveInvitedUsers({
        pool,
        config: cfg({ inactive: 100 }),
        logger: silent,
        now: later,
      }),
    ).toBe(0);
    // 101 days after the reactivation it has.
    const much = new Date(NOW.getTime() + 101 * DAY);
    expect(
      await disableInactiveInvitedUsers({
        pool,
        config: cfg({ inactive: 100 }),
        logger: silent,
        now: much,
      }),
    ).toBe(1);
    expect((await stateOf(id)).status).toBe('disabled');
  });

  it('uses the creation time for a person who never signed in', async () => {
    const never = await invitee({ lastLoginAt: null, createdAt: at(100, -1000) });
    await disableInactiveInvitedUsers({
      pool,
      config: cfg({ inactive: 100 }),
      logger: silent,
      now: NOW,
    });
    expect((await stateOf(never)).status).toBe('disabled');
  });

  it('0 never disables', async () => {
    const id = await invitee({ lastLoginAt: at(5000) });
    const n = await disableInactiveInvitedUsers({
      pool,
      config: cfg({ inactive: 0 }),
      logger: silent,
      now: NOW,
    });
    expect(n).toBe(0);
    expect((await stateOf(id)).status).toBe('active');
  });

  it('leaves administrators, people in the group admin, pending people and disabled people alone', async () => {
    const admin = await invitee({
      isAdmin: true,
      email: 'admin-one@example.org',
      lastLoginAt: at(900),
    });
    const inAdminGroup = await invitee({ lastLoginAt: at(900), groups: ['admin'] });
    const pending = await invitee({ pending: true, lastLoginAt: at(900) });
    const adminDisabled = await invitee({ status: 'disabled', lastLoginAt: at(900) });
    const n = await disableInactiveInvitedUsers({
      pool,
      config: cfg({ inactive: 100 }),
      logger: silent,
      now: NOW,
    });
    expect(n).toBe(0);
    expect((await stateOf(admin)).status).toBe('active');
    expect((await stateOf(inAdminGroup)).status).toBe('active');
    expect((await stateOf(pending)).status).toBe('disabled');
    expect((await stateOf(adminDisabled)).inactive_disabled_at).toBeNull();
  });

  it('never touches an account that is not invited', async () => {
    const { rows } = await t.pool.query(
      `INSERT INTO users (email, display_name, last_login_at) VALUES ('plain@example.org', 'Plain', $1)
       RETURNING id`,
      [at(900)],
    );
    const plain = rows[0].id;
    await disableInactiveInvitedUsers({
      pool,
      config: cfg({ inactive: 100 }),
      logger: silent,
      now: NOW,
    });
    expect((await stateOf(plain)).status).toBe('active');
  });

  it('sets the markers, queues user.disabled, and audits the id only', async () => {
    const id = await invitee({ name: 'Secret Name', lastLoginAt: at(200) });
    await disableInactiveInvitedUsers({
      pool,
      config: cfg({ inactive: 100 }),
      logger: silent,
      now: NOW,
    });
    const events = await outboxFor(id, 'user.disabled');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: 'user.disabled', sub: id, reason: 'scheduled' });
    const [row] = await auditRows(id, 'user.disabled_inactive');
    expect(row).toBeDefined();
    expect(JSON.stringify(row)).not.toContain('Secret Name');
  });

  it('keeps a person who signs in between the selection and the lock', async () => {
    const id = await invitee({ lastLoginAt: at(200) });
    // The selection reads the old sign-in; the sign-in lands before the lock is taken.
    let fired = false;
    const racing = {
      query: async (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
        const res = await t.pool.query(sql, params);
        if (!fired && sql.includes('ORDER BY users.id LIMIT')) {
          fired = true;
          await t.pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [id]);
        }
        return res;
      },
      connect: () => t.pool.connect(),
    };
    const n = await disableInactiveInvitedUsers({
      pool: /** @type {any} */ (racing),
      config: cfg({ inactive: 100 }),
      logger: silent,
      now: NOW,
    });
    expect(fired).toBe(true);
    expect(n).toBe(0);
    expect((await stateOf(id)).status).toBe('active');
  });

  it('runs with INVITES_ENABLED off, for the accounts made earlier', async () => {
    expect(off.config.invites.enabled).toBe(false);
    const { rows } = await off.pool.query(
      `INSERT INTO users (email, display_name, joined_by_invite, last_login_at)
       VALUES (NULL, 'Earlier', true, $1) RETURNING id`,
      [at(900)],
    );
    const id = rows[0].id;
    await runCleanupToCompletion({
      pool: off.pool,
      config: cfgOf(off, { inactive: 100 }),
      mailer,
      logger: silent,
      now: NOW,
    });
    const { rows: after } = await off.pool.query('SELECT status FROM users WHERE id = $1', [id]);
    expect(after[0].status).toBe('disabled');
  });

  it('the whole cleanup run keeps its result shape', async () => {
    /** @type {any} */
    const result = await runCleanupToCompletion({
      pool,
      config: cfg({ inactive: 100 }),
      mailer,
      logger: silent,
      now: NOW,
    });
    expect(Object.keys(result).sort()).toEqual(
      [
        'agentEmailRequests',
        'agentLogins',
        'auditDeleted',
        'auditIpsCleared',
        'autoActivated',
        'autoDisabled',
        'codes',
        'deleted',
        'errors',
        'invitations',
        'payloads',
        'userEmailRequests',
        'warnFailed',
        'warned',
      ].sort(),
    );
  });
});

describe('the inactivity warning for invited people', () => {
  it('warns a person with an address at the period minus the warning days, not a second earlier', async () => {
    // Inactive for 100 days, warned 30 days before: the cut-off is 70 days ago.
    const near = await invitee({ email: 'near@example.org', lastLoginAt: at(70, -1000) });
    const far = await invitee({ email: 'far@example.org', lastLoginAt: at(70, 1000) });
    const n = await warnInvitedUsers({
      pool,
      config: cfg({ inactive: 100, warn: 30 }),
      mailer,
      logger: silent,
      now: NOW,
      cap: 100,
    });
    expect(n).toEqual({ warned: 1, warnFailed: 0 });
    expect(sent.map((s) => s.to)).toEqual(['near@example.org']);
    // The mail says the day the account will be disabled: the sign-in plus the period.
    expect(sent[0].disableOn.toISOString()).toBe(
      new Date(at(70, -1000).getTime() + 100 * DAY).toISOString(),
    );
    expect((await stateOf(near)).inactive_warned_at).toEqual(NOW);
    expect((await stateOf(far)).inactive_warned_at).toBeNull();
  });

  it('warns once', async () => {
    await invitee({ email: 'once@example.org', lastLoginAt: at(80) });
    const cfgNow = cfg({ inactive: 100, warn: 30 });
    await warnInvitedUsers({ pool, config: cfgNow, mailer, logger: silent, now: NOW, cap: 100 });
    const again = await warnInvitedUsers({
      pool,
      config: cfgNow,
      mailer,
      logger: silent,
      now: NOW,
      cap: 100,
    });
    expect(again).toEqual({ warned: 0, warnFailed: 0 });
    expect(sent).toHaveLength(1);
  });

  it('mails only people with an address', async () => {
    const id = await invitee({ email: null, lastLoginAt: at(900) });
    const n = await warnInvitedUsers({
      pool,
      config: cfg(),
      mailer,
      logger: silent,
      now: NOW,
      cap: 100,
    });
    expect(n).toEqual({ warned: 0, warnFailed: 0 });
    expect((await stateOf(id)).inactive_warned_at).toBeNull();
  });

  it('a failed send leaves the warning unset, and the next run sends it', async () => {
    const id = await invitee({ email: 'flaky@example.org', lastLoginAt: at(900) });
    failing = new Set(['flaky@example.org']);
    const first = await warnInvitedUsers({
      pool,
      config: cfg(),
      mailer,
      logger: silent,
      now: NOW,
      cap: 100,
    });
    expect(first).toEqual({ warned: 0, warnFailed: 1 });
    expect((await stateOf(id)).inactive_warned_at).toBeNull();
    const failures = await t.pool.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'mail_error' AND target_id = $1`,
      [id],
    );
    expect(failures.rows[0].n).toBe(1);
    failing = new Set();
    const second = await warnInvitedUsers({
      pool,
      config: cfg(),
      mailer,
      logger: silent,
      now: NOW,
      cap: 100,
    });
    expect(second).toEqual({ warned: 1, warnFailed: 0 });
  });

  it('the cap limits the warnings of one run', async () => {
    await invitee({ email: 'a@example.org', lastLoginAt: at(900) });
    await invitee({ email: 'b@example.org', lastLoginAt: at(900) });
    const n = await warnInvitedUsers({
      pool,
      config: cfg(),
      mailer,
      logger: silent,
      now: NOW,
      cap: 1,
    });
    expect(n.warned).toBe(1);
  });

  it('a sign-in clears the warning', async () => {
    const id = await invitee({ email: 'back@example.org', lastLoginAt: at(900), warnedAt: at(5) });
    await recordSignIn(pool, id);
    expect((await stateOf(id)).inactive_warned_at).toBeNull();
    expect((await stateOf(id)).last_login_at).not.toEqual(at(900));
  });
});

describe('deleting invited people who stayed disabled', () => {
  it('deletes after the deletion period from the disabling, not a second earlier', async () => {
    const gone = await invitee({ inactiveDisabledAt: at(30, -1000), lastLoginAt: at(500) });
    const kept = await invitee({ inactiveDisabledAt: at(30, 1000), lastLoginAt: at(500) });
    const n = await deleteInactiveInvitedUsers({ pool, config: cfg({ del: 30 }), now: NOW });
    expect(n).toBe(1);
    expect(await exists(gone)).toBe(false);
    expect(await exists(kept)).toBe(true);
  });

  it('queues user.deleted with reason inactive', async () => {
    const gone = await invitee({ inactiveDisabledAt: at(40), lastLoginAt: at(500) });
    await deleteInactiveInvitedUsers({ pool, config: cfg({ del: 30 }), now: NOW });
    const events = await outboxFor(gone, 'user.deleted');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: 'user.deleted', sub: gone, reason: 'inactive' });
  });

  it('never deletes an account an administrator disabled', async () => {
    const adminDisabled = await invitee({ status: 'disabled', lastLoginAt: at(5000) });
    await deleteInactiveInvitedUsers({ pool, config: cfg({ del: 30 }), now: NOW });
    expect(await exists(adminDisabled)).toBe(true);
  });

  it('a deletion period below 1 turns deletion off', async () => {
    const gone = await invitee({ inactiveDisabledAt: at(4000), lastLoginAt: at(5000) });
    const n = await deleteInactiveInvitedUsers({ pool, config: cfg({ del: 0 }), now: NOW });
    expect(n).toBe(0);
    expect(await exists(gone)).toBe(true);
  });

  it('a person reactivated since is not deleted', async () => {
    // Reactivation clears inactive_disabled_at, so the deletion never sees the account.
    const id = await invitee({ lastLoginAt: at(400), retentionFrom: at(1) });
    const n = await deleteInactiveInvitedUsers({ pool, config: cfg({ del: 30 }), now: NOW });
    expect(n).toBe(0);
    expect(await exists(id)).toBe(true);
  });

  it('a full run disables, warns and deletes in one pass, and leaves the global rule out of it', async () => {
    const stale = await invitee({ email: 'stale@example.org', lastLoginAt: at(200) });
    const old = await invitee({ inactiveDisabledAt: at(60), lastLoginAt: at(500) });
    const globalSkipped = await invitee({ status: 'disabled', lastLoginAt: at(5000) });
    /** @type {any} */
    const result = await runCleanupToCompletion({
      pool,
      config: cfg({ inactive: 100, del: 30, warn: 30 }),
      mailer,
      logger: silent,
      now: NOW,
    });
    expect(result.errors).toEqual([]);
    expect((await stateOf(stale)).status).toBe('disabled');
    expect(await exists(old)).toBe(false);
    expect(await exists(globalSkipped)).toBe(true);
  });
});

describe('sign-ins count as activity', () => {
  /** @param {ReturnType<typeof createAuthenticator>} auth */
  /** @param {string} id @param {string} displayName @param {ReturnType<typeof createAuthenticator>} auth */
  async function enroll(id, displayName, auth) {
    const binding = `reg-${randomUUID()}`;
    const who = { id, email: /** @type {any} */ (null), displayName };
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

  it('a passkey sign-in to /account updates last_login_at', async () => {
    const id = await invitee({ name: 'Passkey Person', lastLoginAt: at(300) });
    const auth = createAuthenticator({ rpId: 'localhost', origin: t.origin });
    await enroll(id, 'Passkey Person', auth);
    const b = browser('en');
    const options = JSON.parse(
      (await b.go(`${t.issuer}/account/login/passkey/options`, { method: 'POST' })).body,
    );
    const done = await b.go(`${t.issuer}/account/login/passkey`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ response: JSON.stringify(auth.get(options)) }),
    });
    expect(done.finalUrl).toBe(`${t.issuer}/account`);
    const last = (await stateOf(id)).last_login_at;
    expect(Date.now() - new Date(last).getTime()).toBeLessThan(5 * 60 * 1000);
  });

  it('an emailed code on /account/login updates last_login_at', async () => {
    const { rows } = await t.pool.query(
      `INSERT INTO users (email, display_name, last_login_at, last_email_verified_at)
       VALUES ('mailed@example.org', 'Mailed', $1, $1) RETURNING id`,
      [at(300)],
    );
    const id = rows[0].id;
    const b = browser('en');
    const before = t.mails.length;
    await b.post(`${t.issuer}/account/login`, { email: 'mailed@example.org' });
    await vi.waitFor(() => expect(t.mails.length).toBeGreaterThan(before));
    const code = /** @type {any} */ (t.mails.at(-1)).code;
    const done = await b.post(`${t.issuer}/account/login/code`, { code });
    expect(done.finalUrl).toBe(`${t.issuer}/account`);
    const last = (await stateOf(id)).last_login_at;
    expect(Date.now() - new Date(last).getTime()).toBeLessThan(5 * 60 * 1000);
  });

  it('a refresh token grant updates last_login_at, so a long-lived app session keeps the account', async () => {
    const email = 'refresher@example.org';
    const b = browser('en');
    // offline_access is only kept when the request asks for prompt=consent (oidc-provider).
    const { page, verifier, state } = await t.startAuth(b, {
      scope: 'openid email profile phone offline_access',
      prompt: 'consent',
    });
    const path = /** @type {string} */ (t.interactionPath(page.body));
    const done = await signInThrough(t, b, path, email);
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
    const tokens = await t.exchange(done.finalUrl, verifier, state);
    const { rows } = await t.pool.query('SELECT id FROM users WHERE email = $1', [email]);
    const id = rows[0].id;
    // The sign-in writes last_login_at from the listeners after the code exchange, which run
    // asynchronously. Wait until that write has landed, so it cannot overwrite the UPDATE below.
    await vi.waitFor(async () => {
      const last = (await stateOf(id)).last_login_at;
      expect(Date.now() - new Date(last).getTime()).toBeLessThan(5 * 60 * 1000);
    }, 5000);
    // Only the refresh grant can move the sign-in time from here.
    await t.pool.query('UPDATE users SET last_login_at = $2 WHERE id = $1', [id, at(3)]);
    expect(tokens.refresh_token).toBeTruthy();
    await client.refreshTokenGrant(t.rp, /** @type {string} */ (tokens.refresh_token));
    // grant.success writes asynchronously too, so poll for the new sign-in time.
    await vi.waitFor(async () => {
      const last = (await stateOf(id)).last_login_at;
      expect(Date.now() - new Date(last).getTime()).toBeLessThan(5 * 60 * 1000);
    }, 5000);
  });
});

describe("the leader's people page shows the dates", () => {
  /** @param {string} id */
  const sessionCookie = (id) => {
    const sid = `sid-${randomUUID()}`;
    const account = seal(t.config.keyEncryptionSecret, 'account-session', {
      userId: id,
      sid,
      exp: Date.now() + 60 * 60 * 1000,
    });
    const fresh = seal(t.config.keyEncryptionSecret, 'account-fresh', {
      userId: id,
      exp: Date.now() + 10 * 60 * 1000,
    });
    return { sid, cookie: `tunnus_account=${account}; tunnus_acct_fresh=${fresh}` };
  };

  /** A leader who may give the group rota. */
  async function leaderOf() {
    const id = await invitee({ name: 'Leader', groups: ['leaders', 'rota'], lastLoginAt: at(1) });
    return { id, ...sessionCookie(id) };
  }

  it('says "ending soon" with the date for a person without an address who is near disabling, and the deletion date for one already disabled', async () => {
    const leader = await leaderOf();
    // Disabled in 10 days: last sign-in 355 days ago with the default 365-day period.
    await invitee({
      name: 'Nearly Gone',
      lastLoginAt: new Date(Date.now() - 355 * DAY),
      groups: ['rota'],
    });
    // Far from it: 100 days into a 365-day period.
    await invitee({
      name: 'Far Away',
      lastLoginAt: new Date(Date.now() - 100 * DAY),
      groups: ['rota'],
    });
    // Disabled five days ago: deleted in 25 days.
    await invitee({
      name: 'Already Off',
      inactiveDisabledAt: new Date(Date.now() - 5 * DAY),
      lastLoginAt: new Date(Date.now() - 400 * DAY),
      groups: ['rota'],
    });
    const res = await fetch(`${t.issuer}/account/invitations/people`, {
      headers: { cookie: leader.cookie, 'accept-language': 'en' },
    });
    const body = await res.text();
    expect(res.status).toBe(200);
    // One table row per person: check each row on its own.
    const rowOf = (/** @type {string} */ name) =>
      body.split('<tr>').find((r) => r.includes(name)) ?? '';
    expect(body).toContain('Nearly Gone');
    expect(rowOf('Nearly Gone')).toContain('Ending soon: disabled on');
    expect(rowOf('Far Away')).not.toContain('Ending soon');
    expect(rowOf('Far Away')).not.toContain('Deleted on');
    expect(rowOf('Already Off')).toContain('Deleted on');
    expect(rowOf('Already Off')).not.toContain('Ending soon');
  });
});

describe('the mail and the rule helpers', () => {
  it('the warning text names the day and the brand, and never a person', async () => {
    const { buildInvitedInactiveMail } = await import('../src/mail.js');
    const mail = buildInvitedInactiveMail(t.config, 'en', new Date('2026-12-31T12:00:00Z'));
    expect(mail.subject).toContain(t.config.brand.name);
    expect(mail.text).toContain('2026-12-31');
    expect(mail.text).toContain('Signing in');
    const fi = buildInvitedInactiveMail(t.config, 'fi', new Date('2026-12-31T12:00:00Z'));
    expect(fi.text).toContain('2026-12-31');
    const sv = buildInvitedInactiveMail(t.config, 'sv', new Date('2026-12-31T12:00:00Z'));
    expect(sv.text).toContain('2026-12-31');
  });
});
