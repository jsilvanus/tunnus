import http from 'node:http';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { createAdminAuth } from '../src/admin/auth.js';
import { createAdminRouter } from '../src/admin/router.js';
import { createLocalAdminFetch } from '../src/app.js';
import { createMcpHttpApp } from '../src/mcp/http.js';
import { createMcpJwtVerifier, protectedResourceMetadata, verifyMcpJwt } from '../src/mcp/oauth.js';
import { createResourceServerInfoResolver } from '../src/oidc/provider.js';

const ISSUER = 'https://id.example.org';
const RESOURCE = `${ISSUER}/mcp`;
const RESOURCE_METADATA_URL = `${ISSUER}/.well-known/oauth-protected-resource/mcp`;

function makeRsaKey(kid = 'k1') {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  return { jwk, privateKey };
}

/**
 * @param {Record<string, any>} claims
 * @param {import('node:crypto').KeyObject} privateKey
 * @param {string} [kid]
 */
function signJwt(claims, privateKey, kid = 'k1') {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString(
    'base64url',
  );
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString(
    'base64url',
  );
  return `${header}.${payload}.${sig}`;
}

function validClaims(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ISSUER,
    aud: RESOURCE,
    sub: '6f1b1d0e-3c1e-4c7a-9a52-2f0f5a3c9b11',
    client_id: 'test-mcp-client',
    scope: 'openid mcp',
    iat: now - 5,
    exp: now + 300,
    ...overrides,
  };
}

describe('verifyMcpJwt', () => {
  const k1 = makeRsaKey('k1');
  const k2 = makeRsaKey('k2');
  const getJwks = async () => ({ keys: [k1.jwk] });

  it('accepts a valid RS256 token bound to issuer and resource', async () => {
    const token = signJwt(validClaims(), k1.privateKey, 'k1');
    const res = await verifyMcpJwt({ token, issuer: ISSUER, audience: RESOURCE, getJwks });
    expect(res).toMatchObject({
      ok: true,
      sub: '6f1b1d0e-3c1e-4c7a-9a52-2f0f5a3c9b11',
    });
  });

  it('rejects expired, wrong-issuer, wrong-audience, missing-scope, and forged tokens', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases = [
      ['expired', signJwt(validClaims({ exp: now - 10 }), k1.privateKey)],
      ['bad_issuer', signJwt(validClaims({ iss: 'https://other.example' }), k1.privateKey)],
      ['bad_audience', signJwt(validClaims({ aud: 'https://other.example/mcp' }), k1.privateKey)],
      ['missing_scope', signJwt(validClaims({ scope: 'openid profile' }), k1.privateKey)],
      ['bad_signature', signJwt(validClaims(), k2.privateKey, 'k1')],
    ];
    for (const [reason, token] of cases) {
      const res = await verifyMcpJwt({ token, issuer: ISSUER, audience: RESOURCE, getJwks });
      expect(res).toEqual({ ok: false, reason });
    }
  });

  it('refreshes JWKS once when a new kid is encountered', async () => {
    let calls = 0;
    const verify = createMcpJwtVerifier({
      issuer: ISSUER,
      audience: RESOURCE,
      fetchJwks: async () => {
        calls += 1;
        return { keys: calls === 1 ? [k1.jwk] : [k1.jwk, k2.jwk] };
      },
    });
    expect((await verify(signJwt(validClaims(), k1.privateKey, 'k1'))).ok).toBe(true);
    expect(calls).toBe(1);
    expect((await verify(signJwt(validClaims(), k2.privateKey, 'k2'))).ok).toBe(true);
    expect(calls).toBe(2);
  });
});

describe('createMcpHttpApp with OAuth', () => {
  const k1 = makeRsaKey('k1');
  const spec = loadSpec();
  const verifyToken = createMcpJwtVerifier({
    issuer: ISSUER,
    audience: RESOURCE,
    fetchJwks: async () => ({ keys: [k1.jwk] }),
  });
  const app = createMcpHttpApp({
    spec,
    url: ISSUER,
    fetch: async () => new Response(JSON.stringify({ items: [] }), { status: 200 }),
    oauth: {
      resourceUrl: RESOURCE,
      authorizationServerUrl: ISSUER,
      resourceMetadataUrl: RESOURCE_METADATA_URL,
      verifyToken,
      // The subject is not a row in this test; the admin check has its own tests.
      isActiveAdmin: async () => true,
    },
  });

  /** @type {http.Server} */
  let server;
  let base = '';
  beforeAll(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('serves RFC 9728 protected resource metadata', async () => {
    for (const path of [
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-protected-resource',
    ]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(protectedResourceMetadata(RESOURCE, ISSUER));
    }
  });

  it('challenges missing and invalid tokens with 401 and resource_metadata', async () => {
    const missing = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${RESOURCE_METADATA_URL}", scope="mcp"`,
    );

    const invalid = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer not.a.jwt',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${RESOURCE_METADATA_URL}", scope="mcp", error="invalid_token"`,
    );
  });

  it('accepts a valid OAuth JWT and refuses an unverified static tun_ token', async () => {
    const jwt = signJwt(validClaims(), k1.privateKey, 'k1');
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '0.0.0' },
      },
    });
    const withJwt = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${jwt}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: initBody,
    });
    expect(withJwt.status).toBe(200);

    // No resolveTokenUser is configured here, so the tun_ token is not verified and is refused.
    const staticToken = `tun_${'a'.repeat(43)}`;
    const withStatic = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${staticToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: initBody,
    });
    expect(withStatic.status).toBe(401);
    expect(withStatic.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${RESOURCE_METADATA_URL}", scope="mcp", error="invalid_token"`,
    );
  });
});

describe('createAdminAuth with OAuth JWT', () => {
  it('allows active admin users and rejects non-admins or disabled users', async () => {
    /** @param {{ status: string, is_admin: boolean } | undefined} user */
    const makeAuth = (user) =>
      createAdminAuth({
        pool: /** @type {any} */ ({
          query: async (/** @type {string} */ sql) => {
            if (sql.includes('FROM users')) return { rows: user ? [user] : [] };
            return { rows: [] };
          },
        }),
        verifyOAuthToken: async () => ({ ok: true, sub: 'u-1' }),
      });

    /** @param {any} mw */
    const run = (mw) =>
      new Promise((resolve) => {
        const req = /** @type {any} */ ({
          ip: '127.0.0.1',
          headers: { authorization: 'Bearer header.payload.sig' },
        });
        const res = /** @type {any} */ ({
          headers: /** @type {Record<string, string>} */ ({}),
          set(/** @type {string} */ k, /** @type {string} */ v) {
            this.headers[k] = v;
          },
          status(/** @type {number} */ code) {
            this.statusCode = code;
            return this;
          },
          json(/** @type {any} */ body) {
            resolve({ status: this.statusCode, body, req });
          },
        });
        mw(req, res, () => resolve({ status: 200, req }));
      });

    const ok = await run(makeAuth({ status: 'active', is_admin: true }));
    expect(ok.status).toBe(200);
    expect(ok.req.admin.tokenId).toBeNull();

    const notAdmin = await run(makeAuth({ status: 'active', is_admin: false }));
    expect(notAdmin.status).toBe(401);

    const disabled = await run(makeAuth({ status: 'disabled', is_admin: true }));
    expect(disabled.status).toBe(401);
  });

  it('dispatches getMe through createLocalAdminFetch and createAdminRouter with Express res methods', async () => {
    const adminUser = {
      id: '352ab752-99a5-48bd-9b7f-3749a19aad7e',
      email: 'juha.italeino@evl.fi',
      display_name: 'Juha Italeino',
      status: 'active',
      is_admin: true,
      created_at: new Date('2026-11-20T00:00:00.000Z'),
      last_login_at: null,
      last_email_verified_at: null,
      totp_enabled_at: null,
      groups: ['admin'],
    };
    const adminRouter = createAdminRouter({
      config: /** @type {any} */ ({ adminValidateResponses: true }),
      pool: /** @type {any} */ ({
        query: async (/** @type {string} */ sql) => {
          if (sql.includes('FROM users')) return { rows: [adminUser] };
          return { rows: [] };
        },
      }),
      clients: [],
      reloadKeys: async () => {},
      validateResponses: true,
      verifyOAuthToken: async () => ({ ok: true, sub: adminUser.id }),
    });
    const localFetch = createLocalAdminFetch(adminRouter, `${ISSUER}/admin/api/v1`);
    const res = await localFetch(`${ISSUER}/admin/api/v1/me`, {
      method: 'GET',
      headers: { authorization: 'Bearer header.payload.sig', accept: 'application/json' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      user: {
        id: adminUser.id,
        account_type: 'person',
        owner: null,
        email: adminUser.email,
        display_name: adminUser.display_name,
        title: null,
        phone_number: null,
        status: 'active',
        is_admin: true,
        joined_by_invite: false,
        created_at: '2026-11-20T00:00:00.000Z',
        last_login_at: null,
        last_email_verified_at: null,
        activates_at: null,
        disables_at: null,
        disabled_at: null,
        totp_enabled: false,
        passkey_count: 0,
        groups: ['admin'],
      },
    });
  });
});

/**
 * The error the resolver throws for a refused resource (undefined when it does not throw).
 * @param {() => unknown} fn
 * @returns {any}
 */
function refusalOf(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

describe('createResourceServerInfoResolver MCP token lifetime', () => {
  it('returns 3600s TTL and RS256 JWT format for MCP resource indicator', () => {
    const resolver = createResourceServerInfoResolver({
      config: /** @type {any} */ ({ mcp: { resourceUrl: RESOURCE }, issuer: ISSUER }),
      clients: [],
    });
    const info = resolver({}, RESOURCE, {});
    expect(info).toMatchObject({
      scope: 'mcp',
      audience: RESOURCE,
      accessTokenTTL: 3600,
      accessTokenFormat: 'jwt',
      jwt: { sign: { alg: 'RS256' } },
    });
  });
});

describe('createResourceServerInfoResolver: first-party clients and the admin MCP address', () => {
  const ADMIN = 'https://id.example.org/mcp';
  const OTHER_MCP = 'https://extra.example.org/mcp';
  const resolverFor = (
    /** @type {Record<string, any>} */ extra = {},
    /** @type {Record<string, any>[]} */ clients = [],
  ) =>
    createResourceServerInfoResolver({
      config: /** @type {any} */ ({
        issuer: ISSUER,
        mcp: { resourceUrl: ADMIN, resourceUrls: [ADMIN, OTHER_MCP] },
        allowedResourceOrigins: [],
        ...extra,
      }),
      clients,
    });

  it('refuses a first-party client that does not list the admin address', () => {
    const resolver = resolverFor();
    const client = { clientId: 'fp', first_party: true };
    expect(refusalOf(() => resolver({}, ADMIN, client))?.error).toBe('invalid_target');
  });

  it('refuses it also when the origin is allowed or a redirect URI shares Tunnus origin', () => {
    const clients = [{ client_id: 'fp', first_party: true, redirect_uris: [`${ISSUER}/cb`] }];
    const client = { clientId: 'fp', first_party: true, redirect_uris: [`${ISSUER}/cb`] };
    expect(
      refusalOf(() => resolverFor({ allowedResourceOrigins: [ISSUER] }, clients)({}, ADMIN, client))
        ?.error,
    ).toBe('invalid_target');
    expect(refusalOf(() => resolverFor({}, clients)({}, ADMIN, client))?.error).toBe(
      'invalid_target',
    );
  });

  it('refuses it when first_party is only on the registered client', () => {
    const clients = [{ client_id: 'fp', first_party: true }];
    expect(refusalOf(() => resolverFor({}, clients)({}, ADMIN, { clientId: 'fp' }))?.error).toBe(
      'invalid_target',
    );
    expect(
      refusalOf(() =>
        resolverFor({}, clients)({ oidc: { client: { clientId: 'fp' } } }, ADMIN, undefined),
      )?.error,
    ).toBe('invalid_target');
  });

  it('allows a first-party client that lists the admin address exactly', () => {
    const client = { clientId: 'fp', first_party: true, allowed_resources: [ADMIN] };
    expect(resolverFor()({}, ADMIN, client)).toMatchObject({ audience: ADMIN, scope: 'mcp' });
  });

  it('allows a third-party client on the admin address, as before', () => {
    const client = { clientId: 'tp' };
    expect(resolverFor()({}, ADMIN, client)).toMatchObject({ audience: ADMIN });
  });

  it('keeps the other MCP addresses open to a first-party client', () => {
    const client = { clientId: 'fp', first_party: true };
    expect(resolverFor()({}, OTHER_MCP, client)).toMatchObject({ audience: OTHER_MCP });
  });

  it('still refuses another first-party address that no branch allows', () => {
    const client = { clientId: 'fp', first_party: true };
    expect(
      refusalOf(() => resolverFor()({}, 'https://elsewhere.example.org/mcp', client))?.error,
    ).toBe('invalid_target');
  });
});
