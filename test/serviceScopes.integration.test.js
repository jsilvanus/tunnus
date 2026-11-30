import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { browser, REDIRECT, signInThrough, startTunnus } from './helpers/harness.js';
import { createTokenVerifier } from '../src/client/verifyToken.js';
import { createServiceTokenSource } from '../src/client/serviceToken.js';
import { scopeAllows } from '../src/client/scopeAllows.js';
import { configureServiceScopes } from '../src/oidc/serviceScopes.js';

const PRINT = 'https://sipsi.example.org/api/v1';

const CLIENTS = [
  {
    client_id: 'rp',
    client_secret: 'rp-secret',
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: 'client_secret_post',
    first_party: true,
  },
  {
    client_id: 'hall-only',
    client_secret: 'hall-only-secret-0123456789abcdef012',
    grant_types: ['client_credentials'],
    scope: 'print:submit:hall print:read:hall',
    allowed_resources: [PRINT],
  },
  {
    client_id: 'all-printers',
    client_secret: 'all-printers-secret-0123456789abcdef',
    grant_types: ['client_credentials'],
    scope: 'print:submit:*',
    allowed_resources: [PRINT],
  },
];

describe('per-printer service scopes', () => {
  /** @type {Awaited<ReturnType<typeof startTunnus>>} */
  let t;
  beforeAll(async () => {
    t = await startTunnus({
      schema: 'tunnus_service_scopes_test',
      clients: CLIENTS,
      env: { SERVICE_SCOPES: '{"families":{"print":{"instances":["hall","office"]}}}' },
    });
  });
  afterAll(async () => {
    await t.close();
    configureServiceScopes();
  });

  /** @param {string} id @param {string} secret @param {Record<string, string>} params */
  const token = async (id, secret, params) => {
    const res = await fetch(`${t.issuer}/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'client_credentials', ...params }),
    });
    return { status: res.status, body: /** @type {any} */ (await res.json()) };
  };

  const claimsOf = (/** @type {string} */ jwt) =>
    JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));

  it('issues only the printer scopes the client lists', async () => {
    const r = await token('hall-only', CLIENTS[1].client_secret, {
      resource: PRINT,
      scope: 'print:submit:hall print:read:hall',
    });
    expect(r.status).toBe(200);
    expect(claimsOf(r.body.access_token).scope).toBe('print:submit:hall print:read:hall');
  });

  it('refuses a printer scope the client does not list', async () => {
    const r = await token('hall-only', CLIENTS[1].client_secret, {
      resource: PRINT,
      scope: 'print:submit:office',
    });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_scope');
  });

  it('verifies end to end and the resource server decides per printer', async () => {
    const verify = createTokenVerifier({ issuer: t.issuer, audience: PRINT });
    const tokens = createServiceTokenSource({
      tunnusUrl: t.issuer,
      clientId: 'hall-only',
      clientSecret: CLIENTS[1].client_secret,
    });
    const jwt = await tokens.getToken({
      auth: {
        type: 'oidc',
        resource: PRINT,
        scope: 'print:submit:hall',
        grant: 'client_credentials',
      },
    });
    const r = await verify(jwt);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(scopeAllows(r.scopes, 'print:submit', 'hall')).toBe(true);
    expect(scopeAllows(r.scopes, 'print:submit', 'office')).toBe(false);
  });

  it('the wildcard client covers every printer', async () => {
    const r = await token('all-printers', CLIENTS[2].client_secret, {
      resource: PRINT,
      scope: 'print:submit:*',
    });
    expect(r.status).toBe(200);
    expect(scopeAllows(claimsOf(r.body.access_token).scope, 'print:submit', 'office')).toBe(true);
  });

  it('never puts printer scopes in a person token, registered or not', async () => {
    const b = browser();
    const { page, verifier, state } = await t.startAuth(b, {
      scope: 'openid email profile print:submit:hall print:submit:* print:submit:unknown',
    });
    const done = await signInThrough(
      t,
      b,
      /** @type {string} */ (t.interactionPath(page.body)),
      'person.print@example.org',
    );
    const tokens = await t.exchange(done.finalUrl, verifier, state);
    expect(String(tokens.scope ?? '')).not.toContain('print:');
  });
});
