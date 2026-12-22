import { randomUUID } from 'node:crypto';
import * as client from 'openid-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser } from '../src/accounts.js';
import { t as tr } from '../src/i18n.js';
import * as passkeys from '../src/passkeys.js';
import { createAuthenticator } from './helpers/authenticator.js';
import { browser, POST_LOGOUT, REDIRECT, startTunnus } from './helpers/harness.js';

/**
 * Passkeys and agent sign-in together (docs/passkeys-plan.md, docs/agent-accounts-plan.md): a
 * passkey never signs in an agent account, and the sign-in email page shows both the passkey block
 * and the agent sign-in button when both features are on.
 */

const RP = {
  client_id: 'rp',
  client_secret: 'rp-secret',
  redirect_uris: [REDIRECT],
  post_logout_redirect_uris: [POST_LOGOUT],
  token_endpoint_auth_method: 'client_secret_post',
  first_party: true,
  always_include_groups: true,
};
const AGENT_APP = {
  client_id: 'agent-app',
  client_secret: 'agent-app-secret',
  redirect_uris: [REDIRECT],
  post_logout_redirect_uris: [POST_LOGOUT],
  token_endpoint_auth_method: 'client_secret_post',
  grant_types: ['authorization_code', 'refresh_token'],
  first_party: true,
  allow_agents: true,
};

/** @typedef {Awaited<ReturnType<typeof startTunnus>>} Harness */
/** @type {Harness} */
let t;

beforeAll(async () => {
  t = await startTunnus({
    schema: 'tunnus_passkeys_agents_test',
    hostname: 'localhost',
    env: { PASSKEYS_ENABLED: 'true', PASSKEY_RP_ID: 'localhost', AGENTS_ENABLED: 'true' },
    clients: [RP, AGENT_APP],
  });
});
afterAll(async () => {
  await t?.close();
});

let seq = 0;

/** @param {string} label */
async function person(label) {
  const email = `${label}-${++seq}@example.org`;
  const id = await createUser(t.pool, email, [], 'Test Person');
  await t.pool.query('UPDATE users SET last_email_verified_at = now() WHERE id = $1', [id]);
  return { id, email };
}

/** Add a passkey for `user` through the core functions. */
async function enroll(/** @type {{ id: string, email: string }} */ user) {
  const auth = createAuthenticator({ rpId: 'localhost', origin: t.origin });
  const binding = `reg-${randomUUID()}`;
  const who = { id: user.id, email: user.email, displayName: 'Test Person' };
  const opts = await passkeys.registrationOptions(t.pool, t.config, { binding, user: who });
  if (!opts.ok) throw new Error(`registration refused: ${opts.reason}`);
  const result = await passkeys.verifyRegistration(t.pool, t.config, {
    binding,
    user: who,
    response: auth.register(opts.options),
    name: 'My phone',
  });
  if (!result.ok) throw new Error(`registration failed: ${result.reason}`);
  return auth;
}

/** The text of the passkey error line, or undefined. */
const passkeyError = (/** @type {string} */ body) =>
  /<p class="err" role="alert">([^<]*)<\/p>/.exec(body)?.[1];

/** The `/interaction/<uid>` path of a page body. */
const interactionPath = (/** @type {string} */ body) => t.interactionPath(body);

describe('a passkey never signs in an agent account', () => {
  it('refuses a passkey of an agent account exactly like an unknown passkey', async () => {
    const owner = await person('bot-owner');
    const bot = await person('bot-was-person');
    const auth = await enroll(bot);

    // The account becomes an agent after the passkey was registered. The passkey row stays, so
    // only the sign-in check stands between that passkey and the agent account.
    await t.pool.query(
      "UPDATE users SET account_type = 'agent', owner_user_id = $1, is_admin = false WHERE id = $2",
      [owner.id, bot.id],
    );

    const b = browser('en');
    const { page } = await t.startAuth(b);
    const path = /** @type {string} */ (interactionPath(page.body));
    const options = JSON.parse(
      (await b.go(`${t.origin}${path}/passkey/options`, { method: 'POST' })).body,
    );
    const agentTry = await b.post(`${t.origin}${path}/passkey`, {
      response: JSON.stringify(auth.get(options)),
    });

    const unknownBrowser = browser('en');
    const { page: unknownPage } = await t.startAuth(unknownBrowser);
    const unknownPath = /** @type {string} */ (interactionPath(unknownPage.body));
    const unknownOptions = JSON.parse(
      (await unknownBrowser.go(`${t.origin}${unknownPath}/passkey/options`, { method: 'POST' }))
        .body,
    );
    const unknownTry = await unknownBrowser.post(`${t.origin}${unknownPath}/passkey`, {
      response: JSON.stringify(
        createAuthenticator({ rpId: 'localhost', origin: t.origin }).get(unknownOptions),
      ),
    });

    expect(agentTry.res.status).toBe(400);
    expect(agentTry.finalUrl.startsWith(REDIRECT)).toBe(false);
    expect(passkeyError(agentTry.body)).toBe(tr('en', 'passkey_failed'));
    expect(passkeyError(agentTry.body)).toBe(passkeyError(unknownTry.body));
    expect(agentTry.res.status).toBe(unknownTry.res.status);

    const { rows } = await t.pool.query(
      "SELECT details FROM audit_events WHERE action = 'passkey_failed' ORDER BY id DESC LIMIT 1",
    );
    expect(rows[0].details).toEqual({ reason: 'unknown' });
  });
});

describe('the sign-in email page with both features on', () => {
  /**
   * Start a sign-in for the agent-accepting client, in this browser.
   * @param {ReturnType<typeof browser>} b
   */
  async function startAgentAppAuth(b) {
    const verifier = client.randomPKCECodeVerifier();
    const url = new URL(`${t.issuer}/auth`);
    url.search = new URLSearchParams({
      client_id: 'agent-app',
      response_type: 'code',
      redirect_uri: REDIRECT,
      scope: 'openid email profile',
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state: client.randomState(),
    }).toString();
    return b.go(url.href);
  }

  it('shows the passkey block and the agent sign-in button on the first page and after each email POST', async () => {
    const b = browser('en');
    const first = await startAgentAppAuth(b);
    const path = /** @type {string} */ (interactionPath(first.body));
    expect(first.body).toContain('data-passkey="get"');
    expect(first.body).toContain(tr('en', 'agent_signin_button'));
    expect(first.body).toContain(`${path}/agent"`);

    // "Other account" from a signed-out page, and an invalid email, both show the page again.
    const other = await b.post(`${t.origin}${path}/other`, {});
    expect(other.body).toContain('data-passkey="get"');
    expect(other.body).toContain(tr('en', 'agent_signin_button'));

    const invalid = await b.post(`${t.origin}${path}/email`, { email: 'not-an-address' });
    expect(invalid.body).toContain('data-passkey="get"');
    expect(invalid.body).toContain(tr('en', 'agent_signin_button'));
  });

  it('shows the passkey block without the agent button for a client that does not accept agents', async () => {
    const { page } = await t.startAuth(browser('en'));
    expect(page.body).toContain('data-passkey="get"');
    expect(page.body).not.toContain(tr('en', 'agent_signin_button'));
  });
});
