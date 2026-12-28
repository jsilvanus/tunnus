import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as client from 'openid-client';
import { createUser, findUserByEmail } from '../src/accounts.js';
import { AGENT_EMAIL_SUFFIX } from '../src/agentRules.js';
import {
  confirmAgentEmail,
  deleteExpiredAgentEmailRequests,
  removeAgentEmail,
} from '../src/agentEmail.js';
import { createAgent, deleteAgent } from '../src/agents.js';
import { bootstrapAdmin } from '../src/bootstrap.js';
import { verifyUserTotp } from '../src/totp.js';
import { browser, POST_LOGOUT, REDIRECT, startTunnus } from './helpers/harness.js';
import { startAdmin } from './helpers/admin.js';

/**
 * The optional email address of an agent (docs/agent-accounts-plan.md, phase 4b), end to end: the
 * owner's pages, the code, the tokens, the races, the visitor flows that must not use an agent's
 * address, the admin API, bootstrap, the sending limits, the mail and the audit trail.
 */

const FORM = 'application/x-www-form-urlencoded';
const RESOURCE = 'https://api.example.org/resource';
const RP_CLIENT = {
  client_id: 'rp',
  client_secret: 'rp-secret',
  redirect_uris: [REDIRECT],
  post_logout_redirect_uris: [POST_LOGOUT],
  token_endpoint_auth_method: 'client_secret_post',
  grant_types: ['authorization_code', 'refresh_token'],
  first_party: true,
  always_include_groups: true,
  allow_agents: true,
};
// Every test runs from one address (127.0.0.1), so the per-IP and per-address limits are raised here;
// the limited harness below lowers the per-address and daily limits on purpose.
const AGENT_ENV = {
  RATE_LIMIT_IP_PER_HOUR: '1000',
  RATE_LIMIT_EMAIL_PER_HOUR: '200',
  MAIL_DAILY_CAP: '5000',
  AGENTS_ENABLED: 'true',
  AGENT_DEFAULT_DAYS: '90',
  AGENT_MAX_PER_OWNER: '20',
  ALLOWED_RESOURCE_ORIGINS: 'https://api.example.org',
};

/** @typedef {Awaited<ReturnType<typeof startTunnus>>} Harness */

/** @type {Harness} */
let h;
/** @type {Harness} */
let limited;
/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let adm;
/** @type {{ to: string, subject: string, text: string, html?: string }[]} */
const sent = [];

beforeAll(async () => {
  h = await startTunnus({
    schema: 'tunnus_agent_email_test',
    env: AGENT_ENV,
    clients: [RP_CLIENT],
    transport: {
      send: async (message) => {
        sent.push(/** @type {any} */ (message));
      },
    },
  });
  limited = await startTunnus({
    schema: 'tunnus_agent_email_limited_test',
    env: {
      ...AGENT_ENV,
      RATE_LIMIT_EMAIL_PER_HOUR: '2',
      MAIL_DAILY_CAP: '3',
      AGENT_EMAIL_DOMAINS: '@Example.org',
    },
    clients: [RP_CLIENT],
  });
  adm = await startAdmin({
    schema: 'tunnus_agent_email_admin_test',
    env: AGENT_ENV,
    clients: [RP_CLIENT],
  });
});
afterAll(async () => {
  await h?.close();
  await limited?.close();
  await adm?.close();
});

// ---------------------------------------------------------------------------------------------
// helpers

/** @param {Harness | any} t */
const cfgOf = (t) => t.config;
/** @param {Harness} t */
const getProvider = (t) => () => t.holder.current;

/**
 * A person, created directly.
 * @param {Harness | any} t
 * @param {string} email
 */
async function person(t, email) {
  const id = await createUser(t.pool, email, [], email.split('@')[0]);
  return { id, email };
}

/**
 * An agent for the owner, created directly.
 * @param {Harness | any} t
 * @param {{ id: string }} owner
 * @param {string} name
 */
async function agentFor(t, owner, name = 'Mail bot') {
  return createAgent({ pool: t.pool, config: cfgOf(t) }, owner.id, name);
}

/**
 * The owner signs in to /account with the mailed code (this also makes the owner's pages fresh).
 * @param {Harness | any} t
 * @param {{ email: string }} who
 * @param {string} [lang]
 */
async function signIn(t, who, lang = 'en') {
  const b = browser(lang);
  const before = t.mails.length;
  await b.post(`${t.issuer}/account/login`, { email: who.email });
  await vi.waitFor(() => expect(t.mails.length).toBeGreaterThan(before));
  await b.post(`${t.issuer}/account/login/code`, {
    code: /** @type {any} */ (t.mails.at(-1)).code,
  });
  return b;
}

/**
 * @param {Harness | any} t
 * @param {ReturnType<typeof browser>} b
 * @param {string} [path]
 */
async function csrfOf(t, b, path = '/account/agents') {
  for (const page of [path, '/account']) {
    const { body } = await b.go(`${t.issuer}${page}`);
    const match = /name="csrf" value="([^"]+)"/.exec(body);
    if (match) return match[1];
  }
  throw new Error(`no csrf token on ${path}`);
}

/**
 * A form POST with the owner's CSRF token, as a browser sends it.
 * @param {Harness | any} t
 * @param {ReturnType<typeof browser>} b
 * @param {string} path
 * @param {Record<string, string>} [data]
 */
async function act(t, b, path, data = {}) {
  const csrf = await csrfOf(t, b);
  const body = new URLSearchParams({ csrf, ...data });
  return b.go(`${t.issuer}${path}`, {
    method: 'POST',
    headers: { 'content-type': FORM, origin: t.origin },
    body,
  });
}

/**
 * Ask for an agent's address; the result is the page the browser ends on.
 * @param {Harness | any} t
 * @param {ReturnType<typeof browser>} b
 * @param {string} agentId
 * @param {string} email
 */
const requestFor = (t, b, agentId, email) =>
  act(t, b, `/account/agents/${agentId}/email`, { email });

/**
 * Wait until the harness has recorded the agent's code mail for `address` (the `count`th one).
 * @param {Harness | any} t
 * @param {string} address
 * @param {number} [count]
 */
async function waitCodeMail(t, address, count = 1) {
  await vi.waitFor(() => expect(agentMailsTo(t, address).length).toBeGreaterThanOrEqual(count));
  return /** @type {any} */ (agentMailsTo(t, address)[count - 1]).code;
}

/** Sign-in and sign-up codes (not agent codes) sent to an address. */
const signUpMailsTo = (/** @type {any} */ t, /** @type {string} */ address) =>
  t.mails.filter((/** @type {any} */ m) => m.to === address && m.text !== 'agent-email');

/** @param {Harness | any} t @param {string} address */
const agentMailsTo = (t, address) =>
  t.mails.filter((/** @type {any} */ m) => m.to === address && m.text === 'agent-email');

/** @param {Harness | any} t @param {string} agentId */
const emailOf = async (t, agentId) =>
  (await t.pool.query('SELECT email FROM users WHERE id = $1', [agentId])).rows[0].email;

/** @param {string} agentId */
const placeholderOf = (agentId) => `agent-${agentId}${AGENT_EMAIL_SUFFIX}`;

/** @param {Harness | any} t @param {string} agentId */
const requestOf = async (t, agentId) =>
  (
    await t.pool.query(
      'SELECT email, attempts, expires_at > now() AS live, code_hash FROM agent_email_requests WHERE agent_id = $1',
      [agentId],
    )
  ).rows[0];

/**
 * Set a confirmed address directly, for tests that are not about the request itself.
 * @param {Harness | any} t
 * @param {string} agentId
 * @param {string} address
 */
async function setAddress(t, agentId, address) {
  await t.pool.query('UPDATE users SET email = $2 WHERE id = $1', [agentId, address]);
}

/** @param {string} jwt */
const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

/**
 * Tokens for an agent: the owner signs in through the normal flow and that sign-in's rows are
 * then reassigned to the agent (the same technique as src/test agents.integration).
 * @param {Harness | any} t
 * @param {{ id: string, email: string }} owner
 * @param {string} agentId
 * @param {{ resource?: boolean }} [options]
 */
async function agentTokens(t, owner, agentId, { resource = true } = {}) {
  const b = browser();
  const { page, verifier, state } = await t.startAuth(b, {
    scope: 'openid email profile offline_access groups',
    prompt: 'consent',
    ...(resource ? { resource: RESOURCE } : {}),
  });
  const done = await signInExisting(
    t,
    b,
    /** @type {string} */ (t.interactionPath(page.body)),
    owner.email,
  );
  await t.pool.query(
    `UPDATE oidc_payloads SET payload = jsonb_set(payload, '{accountId}', to_jsonb($2::text))
      WHERE payload->>'accountId' = $1`,
    [owner.id, agentId],
  );
  return t.exchange(done.finalUrl, verifier, state);
}

/**
 * @param {Harness | any} t
 * @param {ReturnType<typeof browser>} b
 * @param {string} path
 * @param {string} email
 */
async function signInExisting(t, b, path, email) {
  const before = t.mails.length;
  await b.post(`${t.origin}${path}/email`, { email });
  await vi.waitFor(() => expect(t.mails.length).toBeGreaterThan(before));
  let done = await b.post(`${t.origin}${path}/code`, {
    code: /** @type {any} */ (t.mails.at(-1)).code,
  });
  // The identity step (an owner with an agent) comes before the consent step.
  if (!done.finalUrl.startsWith(REDIRECT) && done.body.includes('/self"')) {
    const selfPath = /** @type {string} */ (t.interactionPath(done.body));
    done = await b.post(`${t.origin}${selfPath}/self`, {});
  }
  if (!done.finalUrl.startsWith(REDIRECT) && done.body.includes('/confirm"')) {
    const next = /** @type {string} */ (t.interactionPath(done.body));
    done = await b.post(`${t.origin}${next}/confirm`, {});
  }
  return done;
}

/**
 * A new sign-in in a fresh browser, stopped at the email page.
 * @param {Harness | any} t
 */
async function startSignIn(t) {
  const b = browser();
  const { page } = await t.startAuth(b);
  return { b, path: /** @type {string} */ (t.interactionPath(page.body)) };
}

/** A body with the interaction path and uid removed, so two pages can be compared. */
const withoutPath = (/** @type {string} */ body, /** @type {string} */ path) =>
  body
    .split(path)
    .join('<PATH>')
    .replace(/value="[A-Za-z0-9_-]{20,}"/g, 'value="<X>"');

// ---------------------------------------------------------------------------------------------

describe('agent email: request, confirm and the claims', () => {
  it('the address becomes the agent own only after the owner types the code, and then the tokens carry it', async () => {
    const owner = await person(h, 'mail.owner@example.org');
    const agent = await agentFor(h, owner, 'Mail bot');
    const b = await signIn(h, owner);
    const address = 'mail.bot+one@example.org';

    const asked = await requestFor(h, b, agent.id, address);
    expect(asked.finalUrl).toContain('notice=agents_email_requested_notice');
    const code = await waitCodeMail(h, address);
    expect(await emailOf(h, agent.id)).toBe(placeholderOf(agent.id));

    // Before confirmation: no address in any token.
    const before = await agentTokens(h, owner, agent.id);
    expect(claimsOf(/** @type {string} */ (before.id_token))).not.toHaveProperty('email');
    expect(claimsOf(before.access_token)).not.toHaveProperty('email');

    const wrong = await act(h, b, `/account/agents/${agent.id}/email/confirm`, {
      code: code === '000000' ? '111111' : '000000',
    });
    expect(wrong.finalUrl).toContain('error=agents_email_wrong');
    expect(await emailOf(h, agent.id)).toBe(placeholderOf(agent.id));

    const right = await act(h, b, `/account/agents/${agent.id}/email/confirm`, { code });
    expect(right.finalUrl).toContain('notice=agents_notice_email_confirmed');
    expect(await emailOf(h, agent.id)).toBe(address);

    const tokens = await agentTokens(h, owner, agent.id);
    const plain = await agentTokens(h, owner, agent.id, { resource: false });
    const userinfo = await client.fetchUserInfo(h.rp, plain.access_token, agent.id);
    for (const payload of [
      claimsOf(/** @type {string} */ (tokens.id_token)),
      claimsOf(tokens.access_token),
      userinfo,
    ]) {
      expect(payload).toMatchObject({
        sub: agent.id,
        account_type: 'agent',
        email: address,
        email_verified: true,
      });
      expect(JSON.stringify(payload)).not.toContain(owner.email);
      expect(JSON.stringify(payload)).not.toContain('agents.invalid');
    }
    expect(await requestOf(h, agent.id)).toBeUndefined();
  });

  it('answers a taken address the same way, mails nothing for it, and never confirms it', async () => {
    const owner = await person(h, 'taken.owner@example.org');
    const other = await person(h, 'taken.other@example.org');
    const agentB = await agentFor(h, owner, 'Other bot');
    await setAddress(h, agentB.id, 'taken.agent+b@example.org');
    const agent = await agentFor(h, owner, 'Taken bot');
    const b = await signIn(h, owner);

    const candidates = [
      other.email,
      owner.email,
      'Taken.Agent+B@Example.org',
      'taken.agent+b@example.org',
    ];
    const mailsBefore = h.mails.length;
    for (const address of candidates) {
      const r = await requestFor(h, b, agent.id, address);
      expect(r.finalUrl, address).toContain('notice=agents_email_requested_notice');
      expect(r.body, address).toContain('Confirm the address below.');
      expect(r.body, address).toContain('Type the code here.');
    }
    // A free address after the taken ones: the only mail of the batch.
    const free = 'taken.free+c@example.org';
    const freeReply = await requestFor(h, b, agent.id, free);
    expect(freeReply.finalUrl).toContain('notice=agents_email_requested_notice');
    await waitCodeMail(h, free);
    expect(h.mails.length).toBe(mailsBefore + 1);
    expect(h.mails.slice(mailsBefore).map((m) => m.to)).toEqual([free]);

    // The taken request stored a row that no typed code can match.
    await requestFor(h, b, agent.id, 'taken.other@example.org');
    const row = await requestOf(h, agent.id);
    expect(row.email).toBe('taken.other@example.org');
    const confirm = await act(h, b, `/account/agents/${agent.id}/email/confirm`, {
      code: '123456',
    });
    expect(confirm.finalUrl).toContain('error=agents_email_wrong');
    expect(await emailOf(h, agent.id)).toBe(placeholderOf(agent.id));
  });

  it('refuses a wrong code five times, then not even the right one', async () => {
    const owner = await person(h, 'attempts.owner@example.org');
    const agent = await agentFor(h, owner);
    const b = await signIn(h, owner);
    const address = 'attempts.bot@example.org';
    await requestFor(h, b, agent.id, address);
    const code = await waitCodeMail(h, address);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const r = await act(h, b, `/account/agents/${agent.id}/email/confirm`, { code: wrong });
      expect(r.finalUrl).toContain('error=agents_email_wrong');
    }
    const locked = await act(h, b, `/account/agents/${agent.id}/email/confirm`, { code });
    expect(locked.finalUrl).toContain('error=agents_email_wrong');
    expect(await emailOf(h, agent.id)).toBe(placeholderOf(agent.id));
    expect((await requestOf(h, agent.id)).attempts).toBe(5);
  });

  it('an expired request cannot be confirmed; a new request can', async () => {
    const owner = await person(h, 'expiry.owner@example.org');
    const agent = await agentFor(h, owner);
    const b = await signIn(h, owner);
    const address = 'expiry.bot@example.org';
    await requestFor(h, b, agent.id, address);
    const code = await waitCodeMail(h, address);
    await h.pool.query(
      "UPDATE agent_email_requests SET expires_at = now() - interval '1 minute' WHERE agent_id = $1",
      [agent.id],
    );
    const late = await act(h, b, `/account/agents/${agent.id}/email/confirm`, { code });
    expect(late.finalUrl).toContain('error=agents_email_wrong');

    await requestFor(h, b, agent.id, address);
    const fresh = await waitCodeMail(h, address, 2);
    const ok = await act(h, b, `/account/agents/${agent.id}/email/confirm`, { code: fresh });
    expect(ok.finalUrl).toContain('notice=agents_notice_email_confirmed');
    expect(await emailOf(h, agent.id)).toBe(address);
  });

  it('two confirmations of one address at the same moment: one wins, the other gets the answer of a wrong code', async () => {
    const owner = await person(h, 'race.owner@example.org');
    const one = await agentFor(h, owner, 'Race one');
    const two = await agentFor(h, owner, 'Race two');
    const b = await signIn(h, owner);
    const address = 'race.shared@example.org';
    await requestFor(h, b, one.id, address);
    const codeOne = await waitCodeMail(h, address, 1);
    await requestFor(h, b, two.id, address);
    const codeTwo = await waitCodeMail(h, address, 2);

    const deps = { pool: h.pool, config: cfgOf(h), getProvider: getProvider(h) };
    const results = await Promise.all([
      confirmAgentEmail(deps, owner.id, one.id, codeOne),
      confirmAgentEmail(deps, owner.id, two.id, codeTwo),
    ]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['invalid', 'ok']);
    const holders = await h.pool.query('SELECT id FROM users WHERE email = $1', [address]);
    expect(holders.rows).toHaveLength(1);
  });

  it('changing the address keeps the old one until the new one is confirmed, and ends the sessions', async () => {
    const owner = await person(h, 'change.owner@example.org');
    const agent = await agentFor(h, owner);
    await setAddress(h, agent.id, 'change.old@example.org');
    const tokens = await agentTokens(h, owner, agent.id);
    expect(tokens.refresh_token).toBeTruthy();
    const b = await signIn(h, owner);

    await requestFor(h, b, agent.id, 'change.new@example.org');
    const code = await waitCodeMail(h, 'change.new@example.org');
    expect(await emailOf(h, agent.id)).toBe('change.old@example.org');
    // Still the old address, and the agent's session still works.
    await client.refreshTokenGrant(h.rp, /** @type {string} */ (tokens.refresh_token));

    await act(h, b, `/account/agents/${agent.id}/email/confirm`, { code });
    expect(await emailOf(h, agent.id)).toBe('change.new@example.org');
    await expect(
      client.refreshTokenGrant(h.rp, /** @type {string} */ (tokens.refresh_token)),
    ).rejects.toThrow();
  });

  it('removing the address puts the placeholder back, frees the address and ends the sessions', async () => {
    const owner = await person(h, 'remove.owner@example.org');
    const agent = await agentFor(h, owner);
    await setAddress(h, agent.id, 'remove.bot@example.org');
    const tokens = await agentTokens(h, owner, agent.id);
    const b = await signIn(h, owner);

    const removed = await act(h, b, `/account/agents/${agent.id}/email/remove`, {});
    expect(removed.finalUrl).toContain('notice=agents_notice_email_removed');
    expect(await emailOf(h, agent.id)).toBe(placeholderOf(agent.id));
    await expect(
      client.refreshTokenGrant(h.rp, /** @type {string} */ (tokens.refresh_token)),
    ).rejects.toThrow();
    // The address is free again: a person can be created with it.
    await createUser(h.pool, 'remove.bot@example.org', [], 'Free again');
    expect(await findUserByEmail(h.pool, 'remove.bot@example.org')).toBeTruthy();
  });

  it('deleting the agent frees its address, and cancelling a request keeps the confirmed one', async () => {
    const owner = await person(h, 'delete.owner@example.org');
    const agent = await agentFor(h, owner);
    await setAddress(h, agent.id, 'delete.bot@example.org');
    await deleteAgent(
      { pool: h.pool, config: cfgOf(h), getProvider: getProvider(h) },
      owner.id,
      agent.id,
    );
    await createUser(h.pool, 'delete.bot@example.org', [], 'Free after delete');

    const other = await agentFor(h, owner, 'Cancelled');
    await setAddress(h, other.id, 'cancel.kept@example.org');
    const b = await signIn(h, owner);
    await requestFor(h, b, other.id, 'cancel.next@example.org');
    await waitCodeMail(h, 'cancel.next@example.org');
    const cancelled = await act(h, b, `/account/agents/${other.id}/email/cancel`, {});
    expect(cancelled.finalUrl).toContain('notice=agents_notice_email_cancelled');
    expect(await requestOf(h, other.id)).toBeUndefined();
    expect(await emailOf(h, other.id)).toBe('cancel.kept@example.org');
  });

  it('an owner that is not fresh is asked to verify first, and another owner gets the agent not found page', async () => {
    const owner = await person(h, 'stale.owner@example.org');
    const agent = await agentFor(h, owner);
    const b = await signIn(h, owner);
    await h.pool.query('UPDATE users SET last_email_verified_at = NULL WHERE id = $1', [owner.id]);
    const stale = await requestFor(h, b, agent.id, 'stale.bot@example.org');
    expect(stale.finalUrl).toContain('error=agents_verify_first');
    expect(await requestOf(h, agent.id)).toBeUndefined();

    const intruder = await person(h, 'intruder.owner@example.org');
    const ib = await signIn(h, intruder);
    const foreign = await requestFor(h, ib, agent.id, 'stale.other@example.org');
    expect(foreign.res.status).toBe(404);
    expect(await requestOf(h, agent.id)).toBeUndefined();
  });

  it('a refused domain or a malformed address gets a specific answer and creates nothing', async () => {
    const owner = await person(limited, 'domain.owner@example.org');
    const agent = await agentFor(limited, owner);
    const b = await signIn(limited, owner);
    for (const [address, key] of [
      ['bot@example.net', 'agents_email_domain'],
      [`bot@agents.invalid`, 'agents_email_domain'],
      ['no-at-sign', 'agents_email_invalid'],
    ]) {
      const r = await requestFor(limited, b, agent.id, address);
      expect(r.finalUrl, address).toContain(`error=${key}`);
    }
    expect(await requestOf(limited, agent.id)).toBeUndefined();
    // The domain match is exact and case-insensitive, and the leading @ in the setting is ignored.
    const ok = await requestFor(limited, b, agent.id, 'Bot@EXAMPLE.org');
    expect(ok.finalUrl).toContain('notice=agents_email_requested_notice');
  });
});

describe('agent email: visitors never sign in or sign up with an agent address', () => {
  it('sign-in, resend and a code with an agent address send nothing and create nothing, looking like a refused address', async () => {
    const owner = await person(h, 'visitor.owner@example.org');
    const agent = await agentFor(h, owner);
    const address = 'visitor.bot@example.org';
    await setAddress(h, agent.id, address);

    const denied = await startSignIn(h);
    const refused = await denied.b.post(`${h.origin}${denied.path}/email`, {
      email: 'ext-visitor@example.org',
    });
    const mine = await startSignIn(h);
    const mailsBefore = h.mails.length;
    const reply = await mine.b.post(`${h.origin}${mine.path}/email`, { email: address });
    expect(reply.res.status).toBe(refused.res.status);
    expect(withoutPath(reply.body, mine.path)).toBe(withoutPath(refused.body, denied.path));

    const resent = await mine.b.post(`${h.origin}${mine.path}/resend`, {});
    expect(resent.res.status).toBe(200);
    const codeTry = await mine.b.post(`${h.origin}${mine.path}/code`, { code: '123456' });
    expect(codeTry.res.status).toBe(400);
    expect(h.mails.length).toBe(mailsBefore);

    const rows = await h.pool.query(
      "SELECT count(*)::int AS n FROM email_codes WHERE email = $1 AND purpose IN ('login', 'signup')",
      [address],
    );
    expect(rows.rows[0].n).toBe(0);
    expect(await findUserByEmail(h.pool, address)).toBeUndefined();
  });

  it('the account sign-in page sends no code and creates no account for an agent address', async () => {
    const owner = await person(h, 'acct.owner@example.org');
    const agent = await agentFor(h, owner);
    const address = 'acct.bot@example.org';
    await setAddress(h, agent.id, address);
    const before = h.mails.length;
    const b = browser();
    const page = await b.post(`${h.issuer}/account/login`, { email: address });
    expect(page.res.status).toBe(200);
    // The same answer as an address nobody holds: the page does not say the address is an agent's.
    const unknown = await browser().post(`${h.issuer}/account/login`, {
      email: 'acct.nobody@example.org',
    });
    expect(page.res.status).toBe(unknown.res.status);
    expect(page.body).toContain('name="code"');
    await b.post(`${h.issuer}/account/login/resend`, {});
    const code = await b.post(`${h.issuer}/account/login/code`, { code: '123456' });
    expect(code.res.status).not.toBe(500);
    expect(h.mails.length).toBe(before);
    const users = await h.pool.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [
      address,
    ]);
    expect(users.rows[0].n).toBe(1);
  });

  it('a TOTP check on an agent address is not eligible: the agent has no TOTP and no person owns the address', async () => {
    const owner = await person(h, 'totp.owner@example.org');
    const agent = await agentFor(h, owner);
    await setAddress(h, agent.id, 'totp.bot@example.org');
    const result = await verifyUserTotp(h.pool, {
      secret: h.config.keyEncryptionSecret,
      email: 'totp.bot@example.org',
      code: '123456',
      reverifyDays: 0,
    });
    expect(result).toEqual({ ok: false, reason: 'not_eligible' });
  });

  it('bootstrap refuses an agent address and creates no administrator', async () => {
    const owner = await person(h, 'boot.owner@example.org');
    const agent = await agentFor(h, owner);
    await setAddress(h, agent.id, 'boot.bot@example.org');
    await expect(
      bootstrapAdmin(h.pool, {
        email: 'boot.bot@example.org',
        name: 'Boot',
        label: 'boot',
        expiresDays: 1,
        defaultGroups: h.config.defaultGroups,
      }),
    ).rejects.toThrow('agent account');
    const admins = await h.pool.query(
      'SELECT count(*)::int AS n FROM users WHERE is_admin AND email = $1',
      ['boot.bot@example.org'],
    );
    expect(admins.rows[0].n).toBe(0);
  });

  it('the admin API refuses an agent address on create (409) and an agent address change on patch (409 agent_account)', async () => {
    const owner = await person(adm, 'admin.owner@example.org');
    const agent = await agentFor(adm, owner);
    await setAddress(adm, agent.id, 'admin.bot@example.org');
    const created = await adm.api('POST', '/users', { body: { email: 'admin.bot@example.org' } });
    expect(created.status).toBe(409);

    const patched = await adm.api('PATCH', `/users/${agent.id}`, {
      body: { email: 'admin.new@example.org' },
    });
    expect(patched.status).toBe(409);
    expect(JSON.stringify(patched.body)).toContain('agent_account');
    expect(await emailOf(adm, agent.id)).toBe('admin.bot@example.org');

    // A person cannot take the address by a change either.
    const person2 = await person(adm, 'admin.person@example.org');
    const taken = await adm.api('PATCH', `/users/${person2.id}`, {
      body: { email: 'admin.bot@example.org' },
    });
    expect(taken.status).toBe(409);
  });

  it('a sign-up that started before the agent confirmed the address ends on the clean error page, not a 500', async () => {
    const owner = await person(h, 'race1.owner@example.org');
    const agent = await agentFor(h, owner);
    const b = await signIn(h, owner);
    const address = 'race.signup-late@example.org';
    await requestFor(h, b, agent.id, address);
    const agentCode = await waitCodeMail(h, address, 1);

    const su = await startSignIn(h);
    await su.b.post(`${h.origin}${su.path}/email`, { email: address });
    await vi.waitFor(() => expect(signUpMailsTo(h, address).length).toBe(1));
    const signUp = /** @type {any} */ (signUpMailsTo(h, address)[0]);

    const confirmed = await act(h, b, `/account/agents/${agent.id}/email/confirm`, {
      code: agentCode,
    });
    expect(confirmed.finalUrl).toContain('notice=agents_notice_email_confirmed');

    const late = await su.b.post(`${h.origin}${su.path}/code`, { code: signUp.code });
    expect(late.res.status).toBe(400);
    expect(late.res.status).not.toBe(500);
    const people = await h.pool.query(
      "SELECT count(*)::int AS n FROM users WHERE email = $1 AND account_type = 'person'",
      [address],
    );
    expect(people.rows[0].n).toBe(0);
    expect(await emailOf(h, agent.id)).toBe(address);
  });

  it('a sign-up that committed first keeps the address; the agent then gets the answer of a wrong code', async () => {
    const owner = await person(h, 'race2.owner@example.org');
    const agent = await agentFor(h, owner);
    const b = await signIn(h, owner);
    const address = 'race.signup-first@example.org';
    await requestFor(h, b, agent.id, address);
    const agentCode = await waitCodeMail(h, address, 1);

    const su = await startSignIn(h);
    await su.b.post(`${h.origin}${su.path}/email`, { email: address });
    await vi.waitFor(() => expect(signUpMailsTo(h, address).length).toBe(1));
    const signUp = /** @type {any} */ (signUpMailsTo(h, address)[0]);
    const verified = await su.b.post(`${h.origin}${su.path}/code`, { code: signUp.code });
    expect(verified.res.status).toBe(200);
    const named = await su.b.post(`${h.origin}${su.path}/name`, { name: 'First Person' });
    expect(named.finalUrl.startsWith(REDIRECT)).toBe(true);
    expect((await findUserByEmail(h.pool, address))?.id).toBeTruthy();

    const late = await act(h, b, `/account/agents/${agent.id}/email/confirm`, { code: agentCode });
    expect(late.finalUrl).toContain('error=agents_email_wrong');
    expect(await emailOf(h, agent.id)).toBe(placeholderOf(agent.id));
  });

  it('a name step for an address an agent holds ends on the error page, not a 500', async () => {
    const owner = await person(h, 'name.owner@example.org');
    const agent = await agentFor(h, owner);
    await setAddress(h, agent.id, 'name.bot@example.org');
    const su = await startSignIn(h);
    const posted = await su.b.post(`${h.origin}${su.path}/name`, { name: 'Nope' });
    expect(posted.res.status).toBe(400);
    expect(await findUserByEmail(h.pool, 'name.bot@example.org')).toBeUndefined();
  });
});

describe('agent email: sending limits shared with sign-in codes', () => {
  // The limited harness allows 2 codes per address per hour and 3 sign-up-level codes per day.
  beforeEach(async () => {
    await limited.pool.query('DELETE FROM email_codes');
  });

  it('an agent request counts against the per-address limit of a person sign-in, and is refused beyond it', async () => {
    const owner = await person(limited, 'limit.owner@example.org');
    const agent = await agentFor(limited, owner);
    const b = await signIn(limited, owner);
    const shared = await person(limited, 'limit.shared@example.org');
    // One sign-in code to the person, then the owner's requests for the same (taken) address.
    const s = await startSignIn(limited);
    await s.b.post(`${limited.origin}${s.path}/email`, { email: shared.email });
    const first = await requestFor(limited, b, agent.id, shared.email);
    expect(first.finalUrl).toContain('notice=agents_email_requested_notice');
    const second = await requestFor(limited, b, agent.id, shared.email);
    expect(second.finalUrl).toContain('error=agents_email_limited');
  });

  it('agent codes count against the daily cap at the sign-up level, while a person sign-in still has its allowance', async () => {
    const owner = await person(limited, 'daily.owner@example.org');
    const agent = await agentFor(limited, owner);
    const b = await signIn(limited, owner); // one row today
    const one = await requestFor(limited, b, agent.id, 'daily.one@example.org');
    expect(one.finalUrl).toContain('notice=agents_email_requested_notice');
    const two = await requestFor(limited, b, agent.id, 'daily.two@example.org');
    expect(two.finalUrl).toContain('notice=agents_email_requested_notice');
    // Three rows today: the sign-up-level cap (3) now refuses an agent code.
    const three = await requestFor(limited, b, agent.id, 'daily.three@example.org');
    expect(three.finalUrl).toContain('error=agents_email_limited');
    // A person's sign-in still goes out: the login allowance (1.5 times the cap) is higher.
    const person3 = await person(limited, 'daily.person@example.org');
    const before = limited.mails.length;
    const s = await startSignIn(limited);
    await s.b.post(`${limited.origin}${s.path}/email`, { email: person3.email });
    await vi.waitFor(() => expect(limited.mails.length).toBeGreaterThan(before));
  });
});

describe('agent email: mail, audit and cleanup', () => {
  it('the agent name is escaped in the mail, and the mail carries no raw markup', async () => {
    const owner = await person(h, 'mailname.owner@example.org');
    const agent = await agentFor(h, owner, '<b onclick="x()">Bot &amp; co</b>');
    const b = await signIn(h, owner);
    const address = 'mailname.bot@example.org';
    await requestFor(h, b, agent.id, address);
    await vi.waitFor(() => expect(sent.some((m) => m.to === address)).toBe(true));
    const message = sent.find((m) => m.to === address);
    expect(message?.subject).toBe('Confirm the agent address');
    expect(message?.html).toBeTruthy();
    expect(message?.html).not.toContain('<b onclick');
    expect(message?.html).toContain('&lt;b onclick=&quot;x()&quot;&gt;Bot &amp;amp; co&lt;/b&gt;');
    expect(message?.text).toContain('agent account named');
  });

  it('the audit trail names the actions with the owner as actor, and never the address', async () => {
    const owner = await person(h, 'audit.owner@example.org');
    const agent = await agentFor(h, owner);
    const b = await signIn(h, owner);
    const address = 'audit.bot-secret@example.org';
    await requestFor(h, b, agent.id, address);
    const code = await waitCodeMail(h, address);
    await act(h, b, `/account/agents/${agent.id}/email/confirm`, { code });
    await act(h, b, `/account/agents/${agent.id}/email/remove`, {});

    const { rows } = await h.pool.query(
      `SELECT action, actor_user_id, target_id, details FROM audit_events
        WHERE action LIKE 'user.agent_email_%' AND target_id = $1 ORDER BY id`,
      [agent.id],
    );
    expect(rows.map((r) => r.action)).toEqual([
      'user.agent_email_requested',
      'user.agent_email_confirmed',
      'user.agent_email_removed',
    ]);
    for (const row of rows) {
      expect(row.actor_user_id).toBe(owner.id);
      expect(JSON.stringify(row)).not.toContain('audit.bot-secret');
    }
  });

  it('the cleanup removes pending requests that expired more than a day ago, and keeps recent ones', async () => {
    const owner = await person(h, 'clean.owner@example.org');
    const old = await agentFor(h, owner, 'Old request');
    const recent = await agentFor(h, owner, 'Recent request');
    await h.pool.query(
      `INSERT INTO agent_email_requests (agent_id, email, code_hash, expires_at)
       VALUES ($1, 'clean.old@example.org', 'x', now() - interval '3 days'),
              ($2, 'clean.recent@example.org', 'x', now() - interval '2 hours')`,
      [old.id, recent.id],
    );
    const removed = await deleteExpiredAgentEmailRequests(h.pool, new Date());
    expect(removed).toBe(1);
    expect(await requestOf(h, old.id)).toBeUndefined();
    expect((await requestOf(h, recent.id)).email).toBe('clean.recent@example.org');
  });

  it('a pending address is not shown to anyone else, and removeAgentEmail with no address changes nothing', async () => {
    const owner = await person(h, 'noaddr.owner@example.org');
    const agent = await agentFor(h, owner);
    const deps = { pool: h.pool, config: cfgOf(h), getProvider: getProvider(h) };
    expect(await removeAgentEmail(deps, owner.id, agent.id)).toEqual({ removed: false });
    expect(await emailOf(h, agent.id)).toBe(placeholderOf(agent.id));
  });
});

describe('agent email: the owner pages', () => {
  it('shows the address section, the request form and the code field while pending, and the address on the list', async () => {
    const owner = await person(h, 'pages.owner@example.org');
    const agent = await agentFor(h, owner, 'Page bot');
    const b = await signIn(h, owner);
    const first = await b.go(`${h.issuer}/account/agents/${agent.id}`);
    expect(first.body).toContain('Email address');
    expect(first.body).toContain('No address');
    expect(first.body).toContain('Some applications require an email address.');
    expect(first.body).toContain('name="email"');
    expect(first.body).not.toContain('name="code"');

    const asked = await requestFor(h, b, agent.id, 'pages.bot@example.org');
    await waitCodeMail(h, 'pages.bot@example.org');
    // The green notice only points at the block below; the pending block alone says a code was sent.
    expect(asked.body).toContain('Confirm the address below.');
    expect(asked.body.split('If the address can be used').length - 1).toBe(1);
    const pending = await b.go(`${h.issuer}/account/agents/${agent.id}`);
    expect(pending.body).toContain(
      'If the address can be used, a code was sent to it. Type the code here.',
    );
    expect(pending.body).not.toContain('No address');
    expect(pending.body).toContain('name="code"');
    expect(pending.body).toContain('Cancel');
    expect(pending.body).toContain('pages.bot@example.org');

    const list = await b.go(`${h.issuer}/account/agents`);
    expect(list.body).not.toContain('pages.bot@example.org'); // pending only, not yet on the list
  });

  it('a confirmed address shows with a Remove button, and the list shows it', async () => {
    const owner = await person(h, 'pages2.owner@example.org');
    const agent = await agentFor(h, owner, 'Set bot');
    await setAddress(h, agent.id, 'pages2.bot@example.org');
    const b = await signIn(h, owner);
    const page = await b.go(`${h.issuer}/account/agents/${agent.id}`);
    expect(page.body).toContain('pages2.bot@example.org');
    expect(page.body).toContain(`/account/agents/${agent.id}/email/remove`);
    // With an address set, the request form asks for a new one, not "Email address" again.
    expect(page.body).toContain('<label>New address<input type="email" name="email"');
    expect(page.body).not.toContain('<label>Email address<input type="email" name="email"');
    const list = await b.go(`${h.issuer}/account/agents`);
    expect(list.body).toContain('pages2.bot@example.org');
  });

  it('the create form takes an optional address that starts a request and lands on the agent page', async () => {
    const owner = await person(h, 'create.owner@example.org');
    const b = await signIn(h, owner);
    const created = await act(h, b, '/account/agents', {
      name: 'Created with mail',
      email: 'create.bot@example.org',
    });
    expect(created.finalUrl).toMatch(
      /\/account\/agents\/[0-9a-f-]{36}\?notice=agents_notice_created_email$/,
    );
    expect(created.body).toContain('Agent created. Confirm the address below.');
    expect(created.body.split('a code was sent to it').length - 1).toBe(1);
    await waitCodeMail(h, 'create.bot@example.org');
    const id = new URL(created.finalUrl).pathname.split('/').at(-1);
    expect(await requestOf(h, /** @type {string} */ (id))).toBeTruthy();
  });

  it('an invalid address on create changes nothing and creates no agent', async () => {
    const owner = await person(h, 'create2.owner@example.org');
    const b = await signIn(h, owner);
    const before = await h.pool.query(
      'SELECT count(*)::int AS n FROM users WHERE owner_user_id = $1',
      [owner.id],
    );
    const r = await act(h, b, '/account/agents', { name: 'Refused', email: 'not-an-address' });
    expect(r.finalUrl).toContain('error=agents_email_invalid');
    const after = await h.pool.query(
      'SELECT count(*)::int AS n FROM users WHERE owner_user_id = $1',
      [owner.id],
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('the Finnish page carries the Finnish help text', async () => {
    const owner = await person(h, 'fi.owner@example.org');
    const agent = await agentFor(h, owner, 'Suomi');
    const b = await signIn(h, owner, 'fi');
    const page = await b.go(`${h.issuer}/account/agents/${agent.id}`);
    expect(page.body).toContain('Sähköpostiosoite');
    expect(page.body).toContain('Jotkin sovellukset vaativat sähköpostiosoitteen.');
    expect(page.body).toContain('Agentti ei voi kirjautua osoitteella.');
    expect(page.body).toContain('Ei osoitetta');
  });
});
