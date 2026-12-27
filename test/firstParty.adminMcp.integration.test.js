import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { browser, REDIRECT, startTunnus } from './helpers/harness.js';

// A first-party client that does not list Tunnus's own admin MCP address cannot ask for it at /auth,
// and gets no grant for it (src/oidc/provider.js). A client that lists it goes on to sign-in.

// The admin MCP address is fixed here, so that the listed client can name it before the start.
const ADMIN_MCP = 'https://id.example.org/mcp';

/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let refused;
/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let listed;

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
});

afterAll(async () => {
  await refused?.close();
  await listed?.close();
});

describe('first-party client and the admin MCP address', () => {
  it('refuses the admin MCP resource at /auth: no sign-in page and no grant for it', async () => {
    const t = refused;
    const adminMcp = t.config.mcp.resourceUrl;
    expect(adminMcp).toBe(ADMIN_MCP);
    const started = await t.startAuth(browser(), { scope: 'openid mcp', resource: adminMcp });
    // The refusal is an error (invalid_target), not the sign-in page.
    expect(started.page.res.status).toBe(500);
    expect(started.page.finalUrl).not.toContain('/interaction/');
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
});
