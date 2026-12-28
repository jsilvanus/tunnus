import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as client from 'openid-client';
import { createUser } from '../src/accounts.js';
import { createAgent } from '../src/agents.js';
import { browser, POST_LOGOUT, REDIRECT, startTunnus } from './helpers/harness.js';
import { startAdmin } from './helpers/admin.js';

/**
 * Which clients accept agent accounts (allow_agents). Owners sign in through the normal browser
 * flow; the rows of that sign-in are then reassigned to the agent (the same trick the agent token
 * tests use, until browser sign-in for agents exists). Everything after that is oidc-provider's
 * own code path: findAccount decides at the code exchange, at refresh, at userinfo, at
 * authorization and at the login policy.
 */

/** A relying party. `accept` decides whether it sets allow_agents. */
const rp = (/** @type {boolean} */ accept) => ({
  client_id: 'rp',
  client_secret: 'rp-secret',
  redirect_uris: [REDIRECT],
  post_logout_redirect_uris: [POST_LOGOUT],
  token_endpoint_auth_method: 'client_secret_post',
  grant_types: ['authorization_code', 'refresh_token'],
  first_party: true,
  always_include_groups: true,
  ...(accept ? { allow_agents: true } : {}),
});

const ENV = { AGENTS_ENABLED: 'true', ALLOWED_RESOURCE_ORIGINS: 'https://api.example.org' };
const SCOPE = 'openid email profile offline_access groups';

/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let refusing;
/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let accepting;

beforeAll(async () => {
  refusing = await startTunnus({
    schema: 'tunnus_agents_clients_refuse',
    env: ENV,
    clients: [rp(false)],
  });
  accepting = await startTunnus({
    schema: 'tunnus_agents_clients_accept',
    env: ENV,
    clients: [rp(true)],
  });
});
afterAll(async () => {
  await refusing?.close();
  await accepting?.close();
});

/** @param {Awaited<ReturnType<typeof startTunnus>>} h @param {string} email */
async function personIn(h, email) {
  const id = await createUser(h.pool, email, [], email.split('@')[0]);
  return { id, email };
}

/** @param {Awaited<ReturnType<typeof startTunnus>>} h @param {{ id: string }} owner */
async function agentFor(h, owner, label = 'Client test agent') {
  return createAgent({ pool: h.pool, config: h.config }, owner.id, label);
}

/**
 * Point every row that belongs to the owner (session, grant, code, tokens) at the agent.
 * @param {Awaited<ReturnType<typeof startTunnus>>} h
 * @param {string} ownerId
 * @param {string} agentId
 */
async function becomeAgent(h, ownerId, agentId) {
  await h.pool.query(
    `UPDATE oidc_payloads SET payload = jsonb_set(payload, '{accountId}', to_jsonb($2::text))
      WHERE payload->>'accountId' = $1`,
    [ownerId, agentId],
  );
}

/**
 * Sign the owner in through the code (and the consent page, when offered). Returns the last
 * response; its finalUrl is the callback when the sign-in succeeded.
 * @param {Awaited<ReturnType<typeof startTunnus>>} h
 * @param {ReturnType<typeof browser>} b
 * @param {string} path
 * @param {string} email
 */
async function signInOwner(h, b, path, email) {
  const before = h.mails.length;
  await b.post(`${h.origin}${path}/email`, { email });
  await vi.waitFor(() => expect(h.mails.length).toBeGreaterThan(before));
  let done = await b.post(`${h.origin}${path}/code`, {
    code: /** @type {any} */ (h.mails.at(-1)).code,
  });
  // The identity step (an owner with an agent) comes before the consent step.
  if (!done.finalUrl.startsWith(REDIRECT) && done.body.includes('/self"')) {
    const selfPath = /** @type {string} */ (h.interactionPath(done.body));
    done = await b.post(`${h.origin}${selfPath}/self`, {});
  }
  if (!done.finalUrl.startsWith(REDIRECT) && done.body.includes('/confirm"')) {
    const next = /** @type {string} */ (h.interactionPath(done.body));
    done = await b.post(`${h.origin}${next}/confirm`, {});
  }
  return done;
}

/**
 * A full owner sign-in with a browser session, returning the callback and the PKCE values.
 * @param {Awaited<ReturnType<typeof startTunnus>>} h
 * @param {string} email
 */
async function ownerCallback(h, email) {
  const b = browser();
  // prompt=consent gives the grant the offline_access scope (as the agent token tests do).
  const { page, verifier, state } = await h.startAuth(b, { scope: SCOPE, prompt: 'consent' });
  const done = await signInOwner(h, b, /** @type {string} */ (h.interactionPath(page.body)), email);
  return { b, done, verifier, state };
}

/** @param {string} jwt */
const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

describe('agents at a client without allow_agents (default)', () => {
  it('refuses the code exchange of an agent', async () => {
    const owner = await personIn(refusing, 'code.refuse@example.org');
    const made = await agentFor(refusing, owner);
    const { verifier, state, done } = await ownerCallback(refusing, owner.email);
    expect(done.finalUrl).toContain('code=');
    await becomeAgent(refusing, owner.id, made.id);
    await expect(refusing.exchange(done.finalUrl, verifier, state)).rejects.toThrow();
  });

  it('refuses the refresh token grant of an agent', async () => {
    const owner = await personIn(refusing, 'refresh.refuse@example.org');
    const made = await agentFor(refusing, owner);
    const { verifier, state, done } = await ownerCallback(refusing, owner.email);
    const tokens = await refusing.exchange(done.finalUrl, verifier, state);
    expect(tokens.refresh_token).toBeTruthy();
    await becomeAgent(refusing, owner.id, made.id);
    await expect(
      client.refreshTokenGrant(refusing.rp, /** @type {string} */ (tokens.refresh_token)),
    ).rejects.toThrow();
  });

  it('refuses an agent prompt=none with access_denied, not interaction_required', async () => {
    const owner = await personIn(refusing, 'none.refuse@example.org');
    const made = await agentFor(refusing, owner);
    const { b } = await ownerCallback(refusing, owner.email);
    await becomeAgent(refusing, owner.id, made.id);
    const { page } = await refusing.startAuth(b, { prompt: 'none' });
    expect(page.finalUrl.startsWith(REDIRECT)).toBe(true);
    const url = new URL(page.finalUrl);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('code')).toBeNull();
  });

  it('shows the refusal page instead of "continue as", and refuses POST /continue', async () => {
    const owner = await personIn(refusing, 'page.refuse@example.org');
    const made = await agentFor(refusing, owner);
    const { b } = await ownerCallback(refusing, owner.email);
    await becomeAgent(refusing, owner.id, made.id);
    const { page } = await refusing.startAuth(b, { scope: SCOPE });
    expect(page.res.status).toBe(403);
    expect(page.body).toContain('does not accept agent accounts');
    expect(page.body).not.toContain('/continue"');
    const path = /** @type {string} */ (refusing.interactionPath(page.body));

    const refused = await b.post(`${refusing.origin}${path}/continue`, {});
    expect(refused.res.status).toBe(403);
    expect(refused.body).toContain('does not accept agent accounts');

    // The way on: sign in with another account, which shows the email form.
    const other = await b.post(`${refusing.origin}${path}/other`, {});
    expect(other.body).toContain('/email"');
  });
});

describe('agents at a client with allow_agents', () => {
  it('issues an ID token and a refresh token to the agent, and refreshes them', async () => {
    const owner = await personIn(accepting, 'accept.owner@example.org');
    const made = await agentFor(accepting, owner, 'Accepted agent');
    const { verifier, state, done } = await ownerCallback(accepting, owner.email);
    await becomeAgent(accepting, owner.id, made.id);
    const tokens = await accepting.exchange(done.finalUrl, verifier, state);
    expect(claimsOf(/** @type {string} */ (tokens.id_token))).toMatchObject({
      sub: made.id,
      account_type: 'agent',
    });
    const again = await client.refreshTokenGrant(
      accepting.rp,
      /** @type {string} */ (tokens.refresh_token),
    );
    expect(claimsOf(/** @type {string} */ (again.id_token))).toMatchObject({ sub: made.id });
  });

  it('lets an agent session continue with prompt=none', async () => {
    const owner = await personIn(accepting, 'accept.none@example.org');
    const made = await agentFor(accepting, owner);
    const { b } = await ownerCallback(accepting, owner.email);
    await becomeAgent(accepting, owner.id, made.id);
    const { page } = await accepting.startAuth(b, { prompt: 'none' });
    expect(new URL(page.finalUrl).searchParams.get('code')).toBeTruthy();
  });
});

describe('flipping allow_agents off', () => {
  it('stops an existing refresh token of an agent', async () => {
    const h = await startAdmin({
      schema: 'tunnus_agents_clients_flip',
      env: ENV,
      clients: [rp(true)],
    });
    try {
      await h.holder.start();
      const owner = await personIn(h, 'flip.owner@example.org');
      const made = await agentFor(h, owner, 'Flipped agent');
      const { verifier, state, done } = await ownerCallback(h, owner.email);
      await becomeAgent(h, owner.id, made.id);
      const tokens = await h.exchange(done.finalUrl, verifier, state);
      const first = await client.refreshTokenGrant(
        h.rp,
        /** @type {string} */ (tokens.refresh_token),
      );
      expect(claimsOf(/** @type {string} */ (first.id_token))).toMatchObject({ sub: made.id });

      expect((await h.api('POST', '/clients/rp/adopt')).status).toBe(200);
      const patched = await h.api('PATCH', '/clients/rp', { body: { allow_agents: false } });
      expect(patched.status).toBe(200);
      expect(patched.body.allow_agents).toBe(false);

      await vi.waitFor(
        async () => {
          await expect(
            client.refreshTokenGrant(h.rp, /** @type {string} */ (first.refresh_token)),
          ).rejects.toThrow();
        },
        { timeout: 5000 },
      );
    } finally {
      await h.close();
    }
  });
});

describe('a person is unaffected', () => {
  it('still signs a person in with prompt=none at a client without allow_agents', async () => {
    const person = await personIn(refusing, 'person.unaffected@example.org');
    const { b } = await ownerCallback(refusing, person.email);
    const { page } = await refusing.startAuth(b, { prompt: 'none' });
    expect(new URL(page.finalUrl).searchParams.get('code')).toBeTruthy();
  });

  it('still shows the continue page to a person', async () => {
    const person = await personIn(refusing, 'person.continue@example.org');
    const { b } = await ownerCallback(refusing, person.email);
    const { page } = await refusing.startAuth(b, { scope: SCOPE });
    expect(page.body).toContain('/continue"');
    expect(page.body).not.toContain('does not accept agent accounts');
  });
});
