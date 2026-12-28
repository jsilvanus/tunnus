import http from 'node:http';
import { randomUUID } from 'node:crypto';
import * as client from 'openid-client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createUser } from '../src/accounts.js';
import { createAgent, pauseAgent } from '../src/agents.js';
import * as passkeys from '../src/passkeys.js';
import { createAuthenticator } from './helpers/authenticator.js';
import { browser, POST_LOGOUT, REDIRECT, startTunnus } from './helpers/harness.js';

/**
 * The identity step with a passkey sign-in, a new account asking for `mcp`, and pausing an agent
 * that is signed in (docs/agent-accounts-plan.md, "Sign-in 2"). Each step must show the identity
 * step for the person and stop an agent's access once it is paused.
 */

const base = {
  redirect_uris: [REDIRECT],
  post_logout_redirect_uris: [POST_LOGOUT],
  token_endpoint_auth_method: 'client_secret_post',
  grant_types: ['authorization_code', 'refresh_token'],
};
/** Back-channel logout requests that the first-party app receives. */
/** @type {string[]} */
const logouts = [];
/** @type {http.Server} */
let backchannel;

const CLIENTS = [
  () => ({
    ...base,
    client_id: 'first-app',
    client_secret: 'first-app-secret',
    first_party: true,
    allow_agents: true,
    backchannel_logout_uri: `http://127.0.0.1:${/** @type {any} */ (backchannel.address()).port}/bc`,
  }),
  {
    redirect_uris: [REDIRECT],
    client_id: 'mcp-app',
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    first_party: false,
    allow_agents: true,
  },
];

/** @typedef {Awaited<ReturnType<typeof startTunnus>>} Harness */
/** @type {Harness} */
let h;

beforeAll(async () => {
  backchannel = http.createServer((q, r) => {
    let d = '';
    q.on('data', (x) => (d += x));
    q.on('end', () => {
      logouts.push(d);
      r.end();
    });
  });
  await new Promise((resolve) => backchannel.listen(0, '127.0.0.1', /** @type {any} */ (resolve)));
  h = await startTunnus({
    schema: 'tunnus_identity_passkey_mcp',
    hostname: 'localhost',
    env: {
      AGENTS_ENABLED: 'true',
      MCP_OAUTH_ENABLED: 'true',
      PASSKEYS_ENABLED: 'true',
      PASSKEY_RP_ID: 'localhost',
      RATE_LIMIT_IP_PER_HOUR: '1000',
      RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE: '1000',
      AGENT_OWNER_GROUPS: 'staff',
    },
    clients: CLIENTS.map((c) => (typeof c === 'function' ? c() : c)),
  });
});
afterAll(async () => {
  await h?.close();
  backchannel?.close();
});

let seq = 0;
/** @param {string} label */
async function person(label, withAgent = true) {
  const email = `${label}-${++seq}@example.org`;
  const id = await createUser(h.pool, email, [], 'Test Person');
  await h.pool.query('UPDATE users SET last_email_verified_at = now() WHERE id = $1', [id]);
  await h.pool.query('INSERT INTO groups (name) VALUES ($1) ON CONFLICT DO NOTHING', ['staff']);
  await h.pool.query(
    'INSERT INTO user_groups (user_id, group_id) SELECT $1, id FROM groups WHERE name = $2 ON CONFLICT DO NOTHING',
    [id, 'staff'],
  );
  if (withAgent)
    await createAgent({ pool: h.pool, config: h.config }, id, 'Reader', { groups: ['staff'] });
  return { id, email };
}

/** Enroll a passkey for `user` through the core functions. */
async function enroll(/** @type {{ id: string, email: string }} */ user) {
  const auth = createAuthenticator({ rpId: 'localhost', origin: h.origin });
  const binding = `reg-${randomUUID()}`;
  const who = { id: user.id, email: user.email, displayName: 'Test Person' };
  const opts = await passkeys.registrationOptions(h.pool, h.config, { binding, user: who });
  if (!opts.ok) throw new Error(`registration refused: ${opts.reason}`);
  const result = await passkeys.verifyRegistration(h.pool, h.config, {
    binding,
    user: who,
    response: auth.register(opts.options),
    name: 'My phone',
  });
  if (!result.ok) throw new Error(`registration failed: ${result.reason}`);
  return auth;
}

/** @param {string} cid @param {boolean} [isPublic] */
async function rp(cid, isPublic = false) {
  return client.discovery(
    new URL(h.issuer),
    cid,
    isPublic ? {} : { client_secret: `${cid}-secret` },
    isPublic ? client.None() : client.ClientSecretPost(`${cid}-secret`),
    { execute: [client.allowInsecureRequests] },
  );
}

/**
 * @param {ReturnType<typeof browser>} b
 * @param {string} cid
 * @param {string} scope
 * @param {boolean} [isPublic]
 */
async function start(b, cid, scope, isPublic = false) {
  const cfg = await rp(cid, isPublic);
  const verifier = client.randomPKCECodeVerifier();
  const state = client.randomState();
  const url = client.buildAuthorizationUrl(cfg, {
    redirect_uri: REDIRECT,
    scope,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    state,
  });
  const page = await b.go(url.href);
  return { cfg, verifier, state, page, path: /** @type {string} */ (h.interactionPath(page.body)) };
}

describe('identity step after a passkey sign-in', () => {
  it('a passkey sign-in shows the identity step, and the owner can finish from it', async () => {
    const owner = await person('passkey-owner');
    const auth = await enroll(owner);
    const b = browser('en');
    const a = await start(b, 'first-app', 'openid email profile');
    const path = a.path;
    const options = JSON.parse(
      (await b.go(`${h.origin}${path}/passkey/options`, { method: 'POST' })).body,
    );
    const signedIn = await b.post(`${h.origin}${path}/passkey`, {
      response: JSON.stringify(auth.get(options)),
    });
    // A passkey is a full sign-in, but the agent choice still comes next, before any code is given.
    expect(signedIn.body).toContain('/self"');
    expect(signedIn.finalUrl.startsWith(REDIRECT)).toBe(false);
    const at = /** @type {string} */ (h.interactionPath(signedIn.body));
    const done = await b.post(`${h.origin}${at}/self`, {});
    expect(done.finalUrl.startsWith(REDIRECT) || done.body.includes('/confirm"')).toBe(true);
  });
});

describe('a new account asking for mcp reaches the identity step', () => {
  it('the person with an agent gets the identity step for an mcp sign-in', async () => {
    const owner = await person('mcp-owner');
    const b = browser('en');
    const a = await start(b, 'mcp-app', 'openid mcp', true);
    const before = h.mails.length;
    await b.post(`${h.origin}${a.path}/email`, { email: owner.email });
    await vi.waitFor(() => expect(h.mails.length).toBeGreaterThan(before));
    const signedIn = await b.post(`${h.origin}${a.path}/code`, {
      code: /** @type {any} */ (h.mails.at(-1)).code,
    });
    expect(signedIn.body).toContain('/self"');
    expect(signedIn.finalUrl.startsWith(REDIRECT)).toBe(false);
  });
});

describe('pausing an agent ends its sign-in', () => {
  it('a paused agent gets no more user info with its access token', async () => {
    const owner = await person('pause-owner');
    const b = browser('en');
    const a = await start(b, 'first-app', 'openid email profile');
    const before = h.mails.length;
    await b.post(`${h.origin}${a.path}/email`, { email: owner.email });
    await vi.waitFor(() => expect(h.mails.length).toBeGreaterThan(before));
    const at = /** @type {string} */ (
      h.interactionPath(
        (
          await b.post(`${h.origin}${a.path}/code`, {
            code: /** @type {any} */ (h.mails.at(-1)).code,
          })
        ).body,
      )
    );
    const agent = (
      await h.pool.query(
        "SELECT id FROM users WHERE owner_user_id = $1 AND account_type = 'agent' LIMIT 1",
        [owner.id],
      )
    ).rows[0].id;
    const d = await b.post(`${h.origin}${at}/as-agent`, { agent });
    const tokens = await client.authorizationCodeGrant(a.cfg, new URL(d.finalUrl), {
      pkceCodeVerifier: a.verifier,
      expectedState: a.state,
      idTokenExpected: true,
    });
    expect(await client.fetchUserInfo(a.cfg, tokens.access_token, agent)).toMatchObject({
      sub: agent,
    });
    await pauseAgent({ pool: h.pool, config: h.config }, owner.id, agent);
    await expect(client.fetchUserInfo(a.cfg, tokens.access_token, agent)).rejects.toThrow();
  });
});

describe('the account page sends the email check back to the agent list', () => {
  it('the list page marks the email check as going back to the agents', async () => {
    const owner = await person('stale-page');
    const b = browser('en');
    await signIntoAccount(h, b, owner.email);
    // The account sign-in just confirmed the address, so make the email check old before the list is shown.
    await h.pool.query(
      "UPDATE users SET last_email_verified_at = now() - interval '1 day' WHERE id = $1",
      [owner.id],
    );
    const list = await b.go(`${h.issuer}/account/agents`);
    expect(list.body).toMatch(/name="next" value="agents"/);
  });

  it('a fresh sign-in with no account session: the link, the account login and the agent come back to the same step', async () => {
    const owner = await person('fresh-round');
    const b = browser('en');
    const a = await start(b, 'first-app', 'openid email profile');
    const before = h.mails.length;
    await b.post(`${h.origin}${a.path}/email`, { email: owner.email });
    await vi.waitFor(() => expect(h.mails.length).toBeGreaterThan(before));
    const identity = await b.post(`${h.origin}${a.path}/code`, {
      code: /** @type {any} */ (h.mails.at(-1)).code,
    });
    const at = /** @type {string} */ (h.interactionPath(identity.body));
    // No account session in this browser: the link sends the person to the account login first.
    await b.go(`${h.origin}${at}/create-agent`);
    await signIntoAccount(h, b, owner.email);
    const list = await b.go(`${h.issuer}/account/agents`);
    const csrf = /name="csrf" value="([^"]+)"/.exec(list.body)?.[1];
    const made = await b.post(`${h.issuer}/account/agents`, {
      csrf: /** @type {string} */ (csrf),
      name: 'Fresh step agent',
    });
    expect(made.finalUrl).toContain(`/interaction/${at.split('/').pop()}`);
    expect(made.finalUrl).not.toContain('notice=');
  });
});

/** Sign into the account pages with an emailed code, in this browser. */
/**
 * @param {Harness} hh
 * @param {ReturnType<typeof browser>} b
 * @param {string} email
 */
async function signIntoAccount(hh, b, email) {
  const before = hh.mails.length;
  await b.post(`${hh.issuer}/account/login`, { email });
  await vi.waitFor(() => expect(hh.mails.length).toBeGreaterThan(before));
  await b.post(`${hh.issuer}/account/login/code`, {
    code: /** @type {any} */ (hh.mails.at(-1)).code,
  });
}
