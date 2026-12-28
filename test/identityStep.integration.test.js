import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as client from 'openid-client';
import { createUser } from '../src/accounts.js';
import { createAgent } from '../src/agents.js';
import { browser, POST_LOGOUT, REDIRECT, startTunnus } from './helpers/harness.js';

// The identity step (docs/agent-accounts-plan.md, "Sign-in 2"): refusals, replays, cross-site
// posts, and a blocked resource. Every check runs at the identity step, after a fresh sign-in.

const RESOURCE_OK = 'https://ok.example.org/api';
const RESOURCE_BLOCKED = 'https://secret.example.org/api';
const base = {
  redirect_uris: [REDIRECT],
  post_logout_redirect_uris: [POST_LOGOUT],
  token_endpoint_auth_method: 'client_secret_post',
  grant_types: ['authorization_code', 'refresh_token'],
  allow_agents: true,
};
const UNKNOWN_AGENT = '00000000-0000-4000-8000-000000000000';

/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let h;
beforeAll(async () => {
  h = await startTunnus({
    schema: 'tunnus_identity_step',
    env: {
      AGENTS_ENABLED: 'true',
      RATE_LIMIT_IP_PER_HOUR: '1000',
      RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE: '1000',
      ALLOWED_RESOURCE_ORIGINS: 'https://ok.example.org,https://secret.example.org',
      AGENT_RESOURCE_URLS: `${RESOURCE_OK},${RESOURCE_BLOCKED}`,
      AGENT_BLOCKED_RESOURCE_URLS: RESOURCE_BLOCKED,
    },
    clients: [
      { ...base, client_id: 'first-app', client_secret: 'first-app-secret', first_party: true },
      { ...base, client_id: 'third-app', client_secret: 'third-app-secret', first_party: false },
      {
        ...base,
        client_id: 'defblk',
        client_secret: 'defblk-secret',
        first_party: true,
        allowed_resources: [RESOURCE_BLOCKED],
      },
      {
        ...base,
        client_id: 'mixed',
        client_secret: 'mixed-secret',
        first_party: true,
        allowed_resources: [RESOURCE_OK, RESOURCE_BLOCKED],
      },
    ],
  });
});
afterAll(() => h?.close());

const claimsOf = (/** @type {string} */ jwt) =>
  JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

/** @param {string} email */
async function person(email) {
  return { id: await createUser(h.pool, email, [], email.split('@')[0]), email };
}

/**
 * Start an authorization for a client. Returns the interaction path and the PKCE state.
 * @param {ReturnType<typeof browser>} b
 * @param {string} cid
 * @param {Record<string, string>} [extra]
 */
async function start(b, cid, extra = {}) {
  const cfg = await client.discovery(
    new URL(h.issuer),
    cid,
    { client_secret: `${cid}-secret` },
    client.ClientSecretPost(`${cid}-secret`),
    { execute: [client.allowInsecureRequests] },
  );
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
 * The emailed code of a person, to the identity step (or wherever the sign-in goes next).
 * @param {ReturnType<typeof browser>} b
 * @param {{ path: string }} a
 * @param {string} email
 */
async function login(b, a, email) {
  const n = h.mails.length;
  await b.post(`${h.origin}${a.path}/email`, { email });
  await vi.waitFor(() => expect(h.mails.length).toBeGreaterThan(n));
  return b.post(`${h.origin}${a.path}/code`, { code: /** @type {any} */ (h.mails.at(-1)).code });
}

/** @param {string} accountId */
const ownerRows = async (accountId) =>
  JSON.stringify(
    (
      await h.pool.query(
        `SELECT type, id, payload FROM oidc_payloads
          WHERE type IN ('Session', 'Grant') AND payload->>'accountId' = $1 ORDER BY 1, 2`,
        [accountId],
      )
    ).rows,
  );

/**
 * The identity step of a fresh sign-in, with an agent of the owner.
 * @param {string} cid
 * @param {{ id: string, email: string }} owner
 * @param {Record<string, string>} [extra]
 */
async function atIdentityStep(cid, owner, extra = {}) {
  const agent = await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Step agent', {
    groups: [],
  });
  const b = browser('en');
  const a = await start(b, cid, extra);
  const p = await login(b, a, owner.email);
  expect(p.body).toContain('/self"');
  return { agent, b, a, p, at: /** @type {string} */ (h.interactionPath(p.body)) };
}

describe('the identity step refuses what it should', () => {
  it("an unknown agent id and another person's agent are refused the same way", async () => {
    const owner = await person('refuse.owner@example.org');
    const other = await person('refuse.other@example.org');
    const otherAgent = await createAgent({ pool: h.pool, config: h.config }, other.id, 'Theirs', {
      groups: [],
    });
    const { b, at } = await atIdentityStep('first-app', owner);
    const rows = await ownerRows(owner.id);
    const unknown = await b.post(`${h.origin}${at}/as-agent`, { agent: UNKNOWN_AGENT });
    const theirs = await b.post(`${h.origin}${at}/as-agent`, { agent: otherAgent.id });
    expect(unknown.res.status).toBe(400);
    expect(theirs.res.status).toBe(400);
    expect(theirs.body).toBe(unknown.body);
    expect(await ownerRows(owner.id)).toBe(rows);
  });

  it('cross-site posts to /self and /as-agent get 403', async () => {
    const owner = await person('crosssite.owner@example.org');
    const { agent, b, at } = await atIdentityStep('first-app', owner);
    const headers = {
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-site': 'cross-site',
    };
    const self = await b.go(`${h.origin}${at}/self`, { method: 'POST', headers, body: '' });
    const asAgent = await b.go(`${h.origin}${at}/as-agent`, {
      method: 'POST',
      headers,
      body: new URLSearchParams({ agent: agent.id }),
    });
    expect(self.res.status).toBe(403);
    expect(asAgent.res.status).toBe(403);
  });

  it('a replay of a finished "my own rights" gets no second code', async () => {
    const owner = await person('replay.owner@example.org');
    const { b, at } = await atIdentityStep('first-app', owner);
    const first = await b.post(`${h.origin}${at}/self`, {});
    expect(first.finalUrl.startsWith(REDIRECT), first.finalUrl).toBe(true);
    const again = await b.post(`${h.origin}${at}/self`, {});
    expect(again.res.status).toBe(400);
    expect(again.finalUrl.startsWith(REDIRECT)).toBe(false);
  });
});

describe('a blocked resource at the identity step', () => {
  it('a request for a blocked resource gets no identity step', async () => {
    const owner = await person('blocked.step@example.org');
    await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Blocked step agent', {
      groups: [],
    });
    const b = browser('en');
    const a = await start(b, 'defblk', { resource: RESOURCE_BLOCKED });
    const p = await login(b, a, owner.email);
    expect(p.body).not.toContain('/self"');
    expect(p.finalUrl.startsWith(REDIRECT), p.finalUrl).toBe(true);
  });

  it('a refresh to a blocked resource is refused for an agent', async () => {
    const owner = await person('refresh.blocked@example.org');
    const { agent, b, a, at } = await atIdentityStep('mixed', owner, {
      scope: 'openid email profile mcp',
      resource: RESOURCE_OK,
    });
    const done = await b.post(`${h.origin}${at}/as-agent`, { agent: agent.id });
    expect(done.finalUrl.startsWith(REDIRECT), done.finalUrl).toBe(true);
    const tokens = await client.authorizationCodeGrant(a.cfg, new URL(done.finalUrl), {
      pkceCodeVerifier: a.verifier,
      expectedState: a.state,
      idTokenExpected: true,
    });
    expect(claimsOf(/** @type {string} */ (tokens.id_token)).sub).toBe(agent.id);
    expect(tokens.refresh_token).toBeTruthy();
    await expect(
      client.refreshTokenGrant(a.cfg, /** @type {string} */ (tokens.refresh_token), {
        resource: RESOURCE_BLOCKED,
      }),
    ).rejects.toThrow();
  });
});
