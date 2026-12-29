import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as client from 'openid-client';
import { createUser } from '../src/accounts.js';
import { createAgent } from '../src/agents.js';
import { t as tr } from '../src/i18n.js';
import { browser, POST_LOGOUT, REDIRECT, signInThrough, startTunnus } from './helpers/harness.js';

/**
 * The "Sign in as an agent" button belongs to the sign-in (email) page only. The "Continue as" page
 * shows no agent choice: the identity step after "Continue" offers the agents (docs/agent-accounts-plan.md,
 * "Sign-in 2"). An agent in its own browser still gets the button on the sign-in page, and "Sign in
 * with another account" from "Continue as" leads to that same page.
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
];
const AGENT_BUTTON = tr('en', 'agent_signin_button');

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
/**
 * @param {boolean} withAgent
 */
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
  return { id, email, agent };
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
 * Start an authorization request for `first-app` in this browser; returns its page and the
 * interaction path (empty when the page has none).
 * @param {ReturnType<typeof browser>} b
 * @param {Record<string, string>} [extra]
 */
async function start(b, extra = {}) {
  const cfg = await rp('first-app');
  const verifier = client.randomPKCECodeVerifier();
  const state = client.randomState();
  const url = client.buildAuthorizationUrl(cfg, {
    redirect_uri: REDIRECT,
    scope: 'openid email profile',
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    state,
    ...extra,
  });
  const page = await b.go(url.href);
  return { cfg, verifier, state, page, path: /** @type {string} */ (h.interactionPath(page.body)) };
}

/**
 * The email form of the sign-in page for `path`, then the emailed code.
 * @param {ReturnType<typeof browser>} b
 * @param {string} path
 * @param {string} email
 */
async function codeSignIn(b, path, email) {
  const before = h.mails.length;
  await b.post(`${h.origin}${path}/email`, { email });
  await vi.waitFor(() => expect(h.mails.length).toBeGreaterThan(before));
  return b.post(`${h.origin}${path}/code`, { code: /** @type {any} */ (h.mails.at(-1)).code });
}

describe('the agent button is on the sign-in page, not on "Continue as"', () => {
  it('a signed-in person sees no agent choice on "Continue as"; the identity step lists the agent and finishes as the agent', async () => {
    const owner = await person(true);
    const b = browser('en');
    const first = await start(b);
    const signed = await signInThrough(h, b, first.path, owner.email, 'Test Person');
    expect(signed.finalUrl.startsWith(REDIRECT)).toBe(true);

    const again = await start(b);
    expect(again.page.body).toContain('/continue"');
    expect(again.page.body).not.toContain(AGENT_BUTTON);
    expect(again.page.body).not.toMatch(/action="[^"]*\/agent"/);

    const identity = await b.post(`${h.origin}${again.path}/continue`, {});
    const at = /** @type {string} */ (h.interactionPath(identity.body));
    expect(identity.body).toContain('Reader');
    const done = await b.post(`${h.origin}${at}/as-agent`, {
      agent: /** @type {any} */ (owner.agent).id,
    });
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
  });

  it('"Sign in with another account" from "Continue as" opens the sign-in page with the button, and the code sign-in goes through', async () => {
    const owner = await person(true);
    const other = await person(false);
    const b = browser('en');
    const first = await start(b);
    await signInThrough(h, b, first.path, owner.email, 'Test Person');

    const again = await start(b);
    const sign = await b.post(`${h.origin}${again.path}/other`, {});
    expect(sign.body).toContain(AGENT_BUTTON);
    expect(sign.body).toMatch(/action="[^"]*\/agent"/);

    const next = /** @type {string} */ (h.interactionPath(sign.body));
    const onCode = await codeSignIn(b, next, other.email);
    const done = onCode.finalUrl.startsWith(REDIRECT)
      ? onCode
      : await b.post(`${h.origin}${next}/name`, { name: 'Test Person' });
    expect(
      done.finalUrl.startsWith(REDIRECT) ||
        done.body.includes('/confirm"') ||
        done.body.includes('/self"'),
    ).toBe(true);
  });

  it('a request that does not get the identity step, with a signed-in person, still has the other-account way in', async () => {
    const owner = await person(false);
    const other = await person(false);
    const b = browser('en');
    const first = await start(b);
    await signInThrough(h, b, first.path, owner.email, 'Test Person');

    // An id_token_hint-style request: the claims parameter skips the identity step for a person with no agents.
    const again = await start(b, { claims: JSON.stringify({ id_token: { email: null } }) });
    const sign = await b.post(`${h.origin}${again.path}/other`, {});
    expect(sign.body).toContain(AGENT_BUTTON);

    const next = /** @type {string} */ (h.interactionPath(sign.body));
    const onCode = await codeSignIn(b, next, other.email);
    expect(
      onCode.body.includes('/self"') ||
        onCode.finalUrl.startsWith(REDIRECT) ||
        onCode.body.includes('/confirm"') ||
        onCode.body.includes('/name"'),
    ).toBe(true);
  });

  it('with no session, the sign-in page has the agent button', async () => {
    const b = browser('en');
    const first = await start(b);
    expect(first.page.body).toContain(AGENT_BUTTON);
    expect(first.page.body).toMatch(/action="[^"]*\/agent"/);
  });
});
