import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as client from 'openid-client';
import { createUser } from '../src/accounts.js';
import { createAgent } from '../src/agents.js';
import { t as tr } from '../src/i18n.js';
import { browser, POST_LOGOUT, REDIRECT, signInThrough, startTunnus } from './helpers/harness.js';

/**
 * The "Sign in as an agent" button belongs to the sign-in (email) page. The "Continue as" page shows
 * no agent choice: the identity step after "Continue" lists the owner's agents (docs/agent-accounts-plan.md,
 * "Sign-in 2"). An agent in its own browser still signs in from the sign-in page, and "Sign in with
 * another account" from "Continue as" leads to that page.
 */

const base = {
  redirect_uris: [REDIRECT],
  post_logout_redirect_uris: [POST_LOGOUT],
  token_endpoint_auth_method: 'client_secret_post',
  grant_types: ['authorization_code', 'refresh_token'],
};
const CLIENTS = [
  {
    ...base,
    client_id: 'first-app',
    client_secret: 'first-app-secret',
    first_party: true,
    allow_agents: true,
  },
  {
    ...base,
    client_id: 'agent-app',
    client_secret: 'agent-app-secret',
    first_party: true,
    allow_agents: true,
  },
];
const AGENT_BUTTON = tr('en', 'agent_signin_button');
const SCOPE = 'openid email profile';

/** @typedef {Awaited<ReturnType<typeof startTunnus>>} Harness */
/** @type {Harness} */
let h;

beforeAll(async () => {
  h = await startTunnus({
    schema: 'tunnus_continue_agent_button',
    env: {
      AGENTS_ENABLED: 'true',
      RATE_LIMIT_IP_PER_HOUR: '1000',
      RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE: '1000',
      AGENT_OWNER_GROUPS: 'staff',
    },
    clients: CLIENTS,
  });
});
afterAll(async () => {
  await h?.close();
});

let seq = 0;
/** @param {boolean} withAgent */
async function person(withAgent) {
  const email = `cab-${++seq}@example.org`;
  const id = await createUser(h.pool, email, [], 'Test Person');
  await h.pool.query('UPDATE users SET last_email_verified_at = now() WHERE id = $1', [id]);
  await h.pool.query('INSERT INTO groups (name) VALUES ($1) ON CONFLICT DO NOTHING', ['staff']);
  await h.pool.query(
    'INSERT INTO user_groups (user_id, group_id) SELECT $1, id FROM groups WHERE name = $2 ON CONFLICT DO NOTHING',
    [id, 'staff'],
  );
  const agent = withAgent
    ? await createAgent({ pool: h.pool, config: h.config }, id, 'Reader', { groups: ['staff'] })
    : undefined;
  return { id, email, agent: /** @type {any} */ (agent) };
}

/** @param {string} cid */
async function rp(cid) {
  return client.discovery(
    new URL(h.issuer),
    cid,
    { client_secret: `${cid}-secret` },
    client.ClientSecretPost(`${cid}-secret`),
    {
      execute: [client.allowInsecureRequests],
    },
  );
}

/**
 * An authorization request in this browser. `path` is the interaction path of its first page.
 * @param {ReturnType<typeof browser>} b
 * @param {string} cid
 * @param {Record<string, string>} [extra]
 */
async function start(b, cid, extra = {}) {
  const cfg = await rp(cid);
  const verifier = client.randomPKCECodeVerifier();
  const state = client.randomState();
  const url = client.buildAuthorizationUrl(cfg, {
    redirect_uri: REDIRECT,
    scope: SCOPE,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    state,
    ...extra,
  });
  const page = await b.go(url.href);
  return { cfg, verifier, state, page, path: /** @type {string} */ (h.interactionPath(page.body)) };
}

/** The owner's own account pages, signed in with the mailed code. @param {string} email */
async function ownerBrowser(email) {
  const b = browser('en');
  const before = h.mails.length;
  await b.post(`${h.issuer}/account/login`, { email });
  await vi.waitFor(() => expect(h.mails.length).toBeGreaterThan(before));
  await b.post(`${h.issuer}/account/login/code`, {
    code: /** @type {any} */ (h.mails.at(-1)).code,
  });
  return b;
}

/** The agent code shown on the agent's page. @param {string} body */
const codeOn = (body) => /class="agent-login-code"[^>]*>([^<]+)</.exec(body)?.[1];

/**
 * The owner types the code and picks the agent in their own browser.
 * @param {ReturnType<typeof browser>} bo
 * @param {string} code
 * @param {string} agentId
 */
async function approve(bo, code, agentId) {
  const csrf = /** @type {string} */ (
    /name="csrf" value="([^"]+)"/.exec(
      (await bo.go(`${h.issuer}/account/agents/approve`)).body,
    )?.[1]
  );
  const first = await bo.post(`${h.issuer}/account/agents/approve`, { csrf, code });
  const hidden = /** @type {string} */ (
    /name="code" value="([^"]+)"/.exec(first.body)?.[1] ?? code
  );
  const csrfConfirm = /** @type {string} */ (
    /name="csrf" value="([^"]+)"/.exec(first.body)?.[1] ?? csrf
  );
  return bo.post(`${h.issuer}/account/agents/approve/confirm`, {
    csrf: csrfConfirm,
    code: hidden,
    agent: agentId,
  });
}

/**
 * The agent's sign-in in the agent's own browser (no owner session there): the code from the
 * sign-in page's agent button, approved by the owner in their own browser, then the agent's page
 * finishes the sign-in. Returns the tokens.
 * @param {string} email the owner's address
 * @param {string} agentId
 * @param {Record<string, string>} [extra]
 */
async function agentSignIn(email, agentId, extra = {}) {
  const ba = browser('en');
  const a = await start(ba, 'agent-app', extra);
  const page = await ba.post(`${h.origin}${a.path}/agent`, {});
  const code = /** @type {string} */ (codeOn(page.body));
  expect(code).toBeTruthy();
  const bo = await ownerBrowser(email);
  const approved = await approve(bo, code, agentId);
  expect(approved.body).toContain('continues by itself');
  let done = await ba.go(`${h.origin}${a.path}/agent`);
  if (!done.finalUrl.startsWith(REDIRECT)) {
    const next = /** @type {string} */ (h.interactionPath(done.body));
    done = await ba.post(`${h.origin}${next}/confirm`, {});
  }
  return client.authorizationCodeGrant(a.cfg, new URL(done.finalUrl), {
    pkceCodeVerifier: a.verifier,
    expectedState: a.state,
    idTokenExpected: true,
  });
}

/** @param {string} jwt */
const subOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).sub;

describe('the agent button is on the sign-in page, not on "Continue as"', () => {
  it('a signed-in person sees no agent choice on "Continue as"; the agent signs in with its code, and the identity step lists the agent', async () => {
    const owner = await person(true);
    const b = browser('en');
    const first = await start(b, 'first-app');
    const signed = await signInThrough(h, b, first.path, owner.email, 'Test Person');
    expect(signed.finalUrl.startsWith(REDIRECT)).toBe(true);

    const continueAs = await start(b, 'agent-app');
    expect(continueAs.page.body).toContain('/continue"');
    expect(continueAs.page.body).not.toContain(AGENT_BUTTON);
    expect(continueAs.page.body).not.toMatch(/action="[^"]*\/agent"/);

    // The agent's own sign-in still works from the Continue as interaction: the code is approved
    // by the owner in their own browser, and the tokens name the agent.
    const tokens = await agentSignIn(owner.email, owner.agent.id);
    expect(subOf(/** @type {string} */ (tokens.id_token))).toBe(owner.agent.id);

    // The identity step after "Continue" lists the agent for the same signed-in person.
    const again = await start(b, 'first-app');
    const identity = await b.post(`${h.origin}${again.path}/continue`, {});
    expect(identity.body).toContain('Reader');
    expect(identity.body).toMatch(/\/as-agent"/);
  });

  it('"Sign in with another account" from "Continue as" opens the sign-in page with the button, and the agent signs in from there', async () => {
    const owner = await person(true);
    const b = browser('en');
    const first = await start(b, 'first-app');
    await signInThrough(h, b, first.path, owner.email, 'Test Person');

    const continueAs = await start(b, 'agent-app');
    const sign = await b.post(`${h.origin}${continueAs.path}/other`, {});
    expect(sign.body).toContain(AGENT_BUTTON);
    expect(sign.body).toMatch(/action="[^"]*\/agent"/);

    // The same sign-in page, reached from "Sign in with another account", is what the agent uses.
    const tokens = await agentSignIn(owner.email, owner.agent.id);
    expect(subOf(/** @type {string} */ (tokens.id_token))).toBe(owner.agent.id);
  });

  it('a request with claims, a signed-in person with an agent: Continue reaches the identity step, and the agent still signs in from "Sign in with another account"', async () => {
    const owner = await person(true);
    const b = browser('en');
    const first = await start(b, 'first-app');
    await signInThrough(h, b, first.path, owner.email, 'Test Person');

    const claims = JSON.stringify({ id_token: { email: null } });
    const continueAs = await start(b, 'agent-app', { claims });
    expect(continueAs.page.body).not.toContain(AGENT_BUTTON);

    // Continue goes past the continue page to the identity step, where the person can still choose self.
    const identity = await b.post(`${h.origin}${continueAs.path}/continue`, {});
    expect(identity.body).toMatch(/\/as-agent"/);
    const self = /** @type {string} */ (h.interactionPath(identity.body));
    const done = await b.post(`${h.origin}${self}/self`, {});
    expect(done.finalUrl.startsWith(REDIRECT) || done.body.includes('/confirm"')).toBe(true);

    // The agent's sign-in from "Sign in with another account" works for the same request.
    const other = await start(b, 'agent-app', { claims });
    const sign = await b.post(`${h.origin}${other.path}/other`, {});
    expect(sign.body).toContain(AGENT_BUTTON);
    const tokens = await agentSignIn(owner.email, owner.agent.id, { claims });
    expect(subOf(/** @type {string} */ (tokens.id_token))).toBe(owner.agent.id);
  });

  it('with no session, the sign-in page has the agent button', async () => {
    const b = browser('en');
    const first = await start(b, 'agent-app');
    expect(first.page.body).toContain(AGENT_BUTTON);
    expect(first.page.body).toMatch(/action="[^"]*\/agent"/);
  });
});
