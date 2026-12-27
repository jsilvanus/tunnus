import * as client from 'openid-client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { browser, REDIRECT, signInThrough, startTunnus } from './helpers/harness.js';

// A first-party client that does not list Tunnus's own admin MCP address cannot ask for it at /auth,
// and gets no grant for it (src/oidc/provider.js). A client that lists it goes on to sign-in.
// A refused resource is an error answer to the client: a redirect to its own redirect URI with
// error=invalid_target at /auth, and a 400 at the token endpoint. Never a server error.

// The admin MCP address is fixed here, so that the listed client can name it before the start.
const ADMIN_MCP = 'https://id.example.org/mcp';
const UNKNOWN_MCP = 'https://unknown.example.org/mcp';

/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let refused;
/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let listed;
/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let consent;
/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let refreshing;

/** @param {Record<string, any>} extra */
const rpClient = (extra) => ({
  client_id: 'rp',
  client_secret: 'rp-secret',
  redirect_uris: [REDIRECT],
  token_endpoint_auth_method: 'client_secret_post',
  first_party: true,
  ...extra,
});

beforeAll(async () => {
  refused = await startTunnus({
    schema: 'tunnus_fp_admin_mcp_refused_it',
    env: { MCP_ENABLED: 'true', MCP_RESOURCE_URL: ADMIN_MCP },
    clients: [rpClient({})],
  });
  listed = await startTunnus({
    schema: 'tunnus_fp_admin_mcp_listed_it',
    env: { MCP_ENABLED: 'true', MCP_RESOURCE_URL: ADMIN_MCP },
    clients: [rpClient({ allowed_resources: [ADMIN_MCP] })],
  });
  consent = await startTunnus({
    schema: 'tunnus_fp_admin_mcp_consent_it',
    env: { MCP_ENABLED: 'true', MCP_RESOURCE_URL: ADMIN_MCP },
    clients: [rpClient({ first_party: false })],
  });
  refreshing = await startTunnus({
    schema: 'tunnus_fp_admin_mcp_refresh_it',
    env: { MCP_ENABLED: 'true', MCP_RESOURCE_URL: ADMIN_MCP },
    clients: [
      rpClient({
        allowed_resources: [ADMIN_MCP],
        grant_types: ['authorization_code', 'refresh_token'],
      }),
    ],
  });
});

afterAll(async () => {
  await refused?.close();
  await listed?.close();
  await consent?.close();
  await refreshing?.close();
});

/**
 * The refresh error for a refresh token and the admin address, or undefined when it succeeds.
 * @param {Awaited<ReturnType<typeof startTunnus>>} t
 * @param {string} refreshToken
 * @returns {Promise<any>}
 */
async function refreshFailure(t, refreshToken) {
  try {
    await client.refreshTokenGrant(t.rp, refreshToken, { resource: ADMIN_MCP });
  } catch (err) {
    return err;
  }
  return undefined;
}

/** @param {string} url */
const errorOf = (url) => new URL(url).searchParams.get('error');

describe('first-party client and the admin MCP address', () => {
  it('answers invalid_target at its redirect URI: no sign-in page, no code, no grant', async () => {
    const t = refused;
    const adminMcp = t.config.mcp.resourceUrl;
    expect(adminMcp).toBe(ADMIN_MCP);
    const b = browser();
    const { page, state } = await t.startAuth(b, { scope: 'openid mcp', resource: adminMcp });
    expect(page.res.status).not.toBe(500);
    expect(page.finalUrl.startsWith(REDIRECT)).toBe(true);
    expect(errorOf(page.finalUrl)).toBe('invalid_target');
    const back = new URL(page.finalUrl);
    expect(back.searchParams.get('state')).toBe(state);
    expect(back.searchParams.get('code')).toBeNull();
    expect(back.searchParams.get('iss')).toBe(t.issuer);
    expect(page.finalUrl).not.toContain('/interaction/');
    const { rows } = await t.pool.query(
      "SELECT payload FROM oidc_payloads WHERE type = 'Grant' AND payload->>'clientId' = 'rp'",
    );
    expect(rows).toHaveLength(0);
  });

  it('lets the same client on to sign-in when it lists the admin address exactly', async () => {
    const t = listed;
    const started = await t.startAuth(browser(), { scope: 'openid mcp', resource: ADMIN_MCP });
    expect(started.page.res.status).toBe(200);
    expect(started.page.finalUrl).toContain('/interaction/');
  });

  it('answers invalid_target to a client that asks for consent and an unknown address', async () => {
    const t = consent;
    const { page, state } = await t.startAuth(browser(), {
      scope: 'openid mcp',
      resource: UNKNOWN_MCP,
    });
    expect(page.res.status).not.toBe(500);
    expect(page.finalUrl.startsWith(REDIRECT)).toBe(true);
    expect(errorOf(page.finalUrl)).toBe('invalid_target');
    expect(new URL(page.finalUrl).searchParams.get('state')).toBe(state);
  });

  it('shows an error page, and no redirect to it, for an unregistered redirect URI', async () => {
    const t = refused;
    const evil = 'https://evil.example.org/cb';
    const { page } = await t.startAuth(browser(), {
      scope: 'openid mcp',
      resource: t.config.mcp.resourceUrl,
      redirect_uri: evil,
    });
    expect(page.res.status).toBe(400);
    expect(page.finalUrl.startsWith(evil)).toBe(false);
    expect(page.finalUrl.startsWith(REDIRECT)).toBe(false);
    expect(page.finalUrl).not.toContain('/interaction/');
  });
});

describe('the token endpoint with a refused address', () => {
  it('refuses a refresh for the admin address after it is taken out of allowed_resources', async () => {
    const t = refreshing;
    // The harness does not start the NOTIFY listener (server.js does); start it for this test.
    await t.holder.start();
    const b = browser();
    const { page, verifier, state } = await t.startAuth(b, {
      scope: 'openid offline_access mcp',
      resource: ADMIN_MCP,
    });
    const done = await signInThrough(
      t,
      b,
      t.interactionPath(page.body) ?? '',
      'person@example.org',
    );
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
    const tokens = await t.exchange(done.finalUrl, verifier, state);
    expect(tokens.refresh_token).toBeTruthy();
    const refreshToken = /** @type {string} */ (tokens.refresh_token);

    // Before the change the client is listed: a refresh for the admin address succeeds.
    expect(await refreshFailure(t, refreshToken)).toBeUndefined();

    // The client stops listing the admin address, the way a change in the store does it: the row,
    // then the client version, then a NOTIFY that the provider listens for (src/oidc/providerHolder.js).
    await t.pool.query(
      `UPDATE oidc_clients SET metadata = metadata - 'allowed_resources' WHERE client_id = 'rp'`,
    );
    await t.pool.query('UPDATE oidc_client_state SET version = version + 1 WHERE id = 1');
    await t.pool.query("SELECT pg_notify('tunnus_clients', '')");

    // The provider reloads in the background; the refresh is refused once it has.
    await vi.waitFor(
      async () => {
        const failure = await refreshFailure(t, refreshToken);
        expect(failure?.error).toBe('invalid_target');
        expect(failure?.access_token).toBeUndefined();
      },
      { timeout: 5000, interval: 200 },
    );
  });
});
