import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import express from 'express';
import { loadConfig } from '../src/config.js';
import { generateKey } from '../src/oidc/keys.js';
import { createInteractionRouter } from '../src/web/interactions.js';
import {
  createCimdAllowFetch,
  createProvider,
  createResourceServerInfoResolver,
} from '../src/oidc/provider.js';

describe('CIMD & Multi-Resource Configuration', () => {
  const baseEnv = {
    ISSUER: 'https://id.example.org',
    ALLOW_CONSOLE_MAIL: 'true',
    DATABASE_URL: 'postgres://localhost/tunnus',
    KEY_ENCRYPTION_SECRET: '0123456789abcdef0123456789abcdef',
    COOKIE_SECRETS: 'cookie-secret-01234567890123456789',
    MCP_OAUTH_ENABLED: 'true',
  };

  it('parses MCP_RESOURCE_URLS and resolves all configured resource URLs', () => {
    const config = loadConfig({
      ...baseEnv,
      MCP_RESOURCE_URL: 'https://gw1.example.org/mcp/',
      MCP_RESOURCE_URLS: 'https://gw2.example.org/mcp, https://gw3.example.org/mcp/',
    });
    expect(config.mcp.resourceUrl).toBe('https://gw1.example.org/mcp');
    expect(config.mcp.resourceUrls).toEqual([
      'https://gw1.example.org/mcp',
      'https://gw2.example.org/mcp',
      'https://gw3.example.org/mcp',
    ]);

    const resolver = createResourceServerInfoResolver({ config, clients: [] });
    expect(resolver({}, 'https://gw1.example.org/mcp', null)?.audience).toBe(
      'https://gw1.example.org/mcp',
    );
    expect(resolver({}, 'https://gw2.example.org/mcp', null)?.audience).toBe(
      'https://gw2.example.org/mcp',
    );
    expect(resolver({}, 'https://gw3.example.org/mcp', null)?.audience).toBe(
      'https://gw3.example.org/mcp',
    );
    expect(() => resolver({}, 'https://other.example.org/mcp', null)).toThrow();
    let refused = /** @type {any} */ (undefined);
    try {
      resolver({}, 'https://other.example.org/mcp', null);
    } catch (err) {
      refused = err;
    }
    expect(refused?.error).toBe('invalid_target');
  });

  it('enforces CIMD loopback and host allow-list rules', async () => {
    const defaultAllow = createCimdAllowFetch({ cimdAllowLoopback: false, cimdAllowedHosts: [] });
    expect(await defaultAllow({}, 'https://localhost:3000/client.json')).toBe(false);
    expect(await defaultAllow({}, 'https://127.0.0.1:8443/client.json')).toBe(false);
    expect(await defaultAllow({}, 'https://gateway.example.org/client.json')).toBe(true);

    const loopbackAllow = createCimdAllowFetch({ cimdAllowLoopback: true, cimdAllowedHosts: [] });
    expect(await loopbackAllow({}, 'https://localhost:3000/client.json')).toBe(true);
    expect(await loopbackAllow({}, 'https://127.0.0.1:8443/client.json')).toBe(true);
    expect(await loopbackAllow({}, 'https://gateway.example.org/client.json')).toBe(true);

    const hostRestricted = createCimdAllowFetch({
      cimdAllowLoopback: false,
      cimdAllowedHosts: ['trusted.example.org'],
    });
    expect(await hostRestricted({}, 'https://trusted.example.org/client.json')).toBe(true);
    expect(await hostRestricted({}, 'https://untrusted.example.org/client.json')).toBe(false);
    expect(await hostRestricted({}, 'https://localhost:3000/client.json')).toBe(false);
  });
});

describe('Refresh token exchange with resource indicator', () => {
  it('exchanges a refresh token for an access token scoped to a requested downstream resource', async () => {
    const { priv } = generateKey();
    /** @type {Map<string, any>} */
    const store = new Map();

    const pool = /** @type {any} */ ({
      query: async (/** @type {string} */ sql, /** @type {any[]} */ params = []) => {
        if (sql.includes('INSERT INTO oidc_payloads')) {
          const [type, id, payload, grantId, uid, userCode, expiresAt] = params;
          store.set(`${type}:${id}`, {
            id,
            type,
            payload: typeof payload === 'string' ? JSON.parse(payload) : payload,
            grant_id: grantId,
            user_code: userCode,
            uid,
            expires_at: expiresAt,
            consumed_at: null,
          });
          return { rows: [] };
        }
        if (
          sql.includes('SELECT payload, consumed_at FROM oidc_payloads WHERE type = $1 AND id = $2')
        ) {
          const rec = store.get(`${params[0]}:${params[1]}`);
          return { rows: rec ? [rec] : [] };
        }
        if (sql.includes('UPDATE oidc_payloads SET consumed_at = now()')) {
          const rec = store.get(`${params[0]}:${params[1]}`);
          if (rec) rec.consumed_at = new Date();
          return { rows: [] };
        }
        if (sql.includes('FROM users')) {
          return {
            rows: [
              {
                id: params[0],
                email: 'user@example.org',
                display_name: 'Test User',
                title: null,
                phone_number: null,
                profile_photo_id: null,
                profile_photo_mime: null,
                profile_photo_updated_at: null,
                status: 'active',
                activates_at: null,
                disables_at: null,
                disabled_at: null,
                groups: ['parish/member'],
              },
            ],
          };
        }
        return { rows: [] };
      },
    });

    const config = /** @type {any} */ ({
      issuer: 'http://127.0.0.1',
      basePath: '',
      cookieSecrets: ['cookie-secret-01234567890123456789'],
      sessionTtlDays: 14,
      defaultLocale: 'en',
      allowedResourceOrigins: [],
      mcp: {
        oauthEnabled: true,
        resourceUrl: 'https://gateway.example.org/mcp',
        resourceUrls: ['https://gateway.example.org/mcp'],
        cimdAllowLoopback: false,
        cimdAllowedHosts: [],
      },
    });

    const clients = [
      {
        client_id: 'mcp-gateway',
        client_secret: 'gw-secret',
        redirect_uris: ['https://gateway.example.org/cb'],
        grant_types: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_method: 'client_secret_post',
        allowed_resources: [
          'https://gateway.example.org/mcp',
          'https://downstream.example.org/mcp',
        ],
        first_party: true,
      },
    ];

    const provider = createProvider({ config, pool, clients, jwks: { keys: [priv] } });

    const grant = new provider.Grant({
      clientId: 'mcp-gateway',
      accountId: 'user-uuid-1',
    });
    grant.addOIDCScope('openid offline_access mcp');
    grant.addResourceScope('https://gateway.example.org/mcp', 'openid offline_access mcp');
    grant.addResourceScope('https://downstream.example.org/mcp', 'openid offline_access mcp');
    const grantId = await grant.save();

    const rt = new provider.RefreshToken({
      client: /** @type {any} */ (await provider.Client.find('mcp-gateway')),
      accountId: 'user-uuid-1',
      clientId: 'mcp-gateway',
      grantId,
      gty: 'authorization_code',
      scope: 'openid offline_access mcp',
      resource: ['https://gateway.example.org/mcp', 'https://downstream.example.org/mcp'],
    });
    const refreshToken = await rt.save();

    const server = http.createServer(provider.callback()).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      const res = await fetch(`http://127.0.0.1:${port}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: 'mcp-gateway',
          client_secret: 'gw-secret',
          resource: 'https://downstream.example.org/mcp',
        }).toString(),
      });
      const body = await res.json();
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(body.access_token).toBeTruthy();

      const jwtPayload = JSON.parse(
        Buffer.from(body.access_token.split('.')[1], 'base64url').toString('utf8'),
      );
      expect(jwtPayload.aud).toBe('https://downstream.example.org/mcp');
      expect(jwtPayload.sub).toBe('user-uuid-1');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

const CIMD_DOC_URL = 'https://client.example.net/client.json';
const CIMD_REDIRECT = 'https://client.example.net/cb';
const CIMD_RESOURCE = 'https://mcp.example.org/mcp';
const CIMD_STAFF_USER_ID = '22222222-2222-4222-8222-222222222222';
const CIMD_REDIRECT_REG = 'https://registered.example.org/cb';
const CIMD_REGISTERED_ID = 'registered-first-party';

/** @type {Record<string, unknown> | null} */
let cimdDocument = null;
/** @type {typeof fetch} */
let realFetch;

/** @param {string} baseUrl @param {string} clientId @param {Record<string, string>} [extra] */
function buildAuthUrl(baseUrl, clientId, extra = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const url = new URL(`${baseUrl}/auth`);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set(
    'redirect_uri',
    clientId === CIMD_REGISTERED_ID ? CIMD_REDIRECT_REG : CIMD_REDIRECT,
  );
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile groups mcp');
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', randomBytes(16).toString('hex'));
  for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
  return { url: url.href, verifier };
}

/** @param {string} body */
function interactionPath(body) {
  return /action="([^"]*\/interaction\/[^/"]+)\//.exec(body)?.[1];
}

/** One example value per operator-only key. */
const OPERATOR_VALUES = {
  first_party: true,
  always_include_groups: true,
  allow_anonymous: true,
  allow_agents: true,
  disabled: false,
  allowed_resources: [CIMD_RESOURCE],
  directory_groups: ['staff'],
};

/**
 * Minimal in-memory pool for a sign-in plus CIMD authorization flow (no PostgreSQL).
 * @returns {any}
 */
function createCimdPool() {
  /** @type {Map<string, any>} */
  const payloads = new Map();
  const key = (/** @type {string} */ type, /** @type {string} */ id) => `${type}:${id}`;
  const live = (/** @type {any} */ r) => !r.expires_at || r.expires_at > new Date();
  return {
    payloads,
    /** @param {string} sql @param {any[]} [params] */
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('INSERT INTO oidc_payloads')) {
        const [type, id, payload, grantId, uid, userCode, expiresAt] = params;
        const prev = payloads.get(key(type, id));
        payloads.set(key(type, id), {
          type,
          id,
          payload: structuredClone(payload),
          grant_id: grantId,
          uid,
          user_code: userCode,
          expires_at: expiresAt,
          consumed_at: prev?.consumed_at ?? null,
        });
        return { rows: [], rowCount: 1 };
      }
      if (
        s.startsWith('SELECT payload, consumed_at FROM oidc_payloads WHERE type = $1 AND id = $2')
      ) {
        const r = payloads.get(key(params[0], params[1]));
        return { rows: r && live(r) ? [{ payload: r.payload, consumed_at: r.consumed_at }] : [] };
      }
      if (
        s.startsWith('SELECT payload, consumed_at FROM oidc_payloads WHERE type = $1 AND uid = $2')
      ) {
        const r = [...payloads.values()].find(
          (x) => x.type === params[0] && x.uid === params[1] && live(x),
        );
        return { rows: r ? [{ payload: r.payload, consumed_at: r.consumed_at }] : [] };
      }
      if (s.startsWith('DELETE FROM oidc_payloads WHERE type = $1 AND id = $2')) {
        const deleted = payloads.delete(key(params[0], params[1]));
        return { rows: [], rowCount: deleted ? 1 : 0 };
      }
      if (s.startsWith('UPDATE oidc_payloads SET consumed_at = now()')) {
        const r = payloads.get(key(params[0], params[1]));
        if (r) r.consumed_at = new Date();
        return { rows: [], rowCount: r ? 1 : 0 };
      }
      if (s.startsWith('DELETE FROM oidc_payloads WHERE grant_id = $1')) {
        let count = 0;
        for (const [k, r] of payloads) {
          if (r.grant_id === params[0]) {
            payloads.delete(k);
            count++;
          }
        }
        return { rows: [], rowCount: count };
      }
      if (s.startsWith('INSERT INTO audit_events')) return { rows: [], rowCount: 1 };
      if (s.includes('FROM users u')) {
        if (params[0] !== CIMD_STAFF_USER_ID) return { rows: [] };
        return {
          rows: [
            {
              id: CIMD_STAFF_USER_ID,
              email: 'staff@example.org',
              display_name: 'Staff User',
              status: 'active',
              activates_at: null,
              disables_at: null,
              groups: ['all', 'staff'],
            },
          ],
        };
      }
      if (s.startsWith('UPDATE users')) return { rows: [], rowCount: 1 };
      if (
        s.startsWith('DELETE FROM login_challenges') ||
        s.startsWith('DELETE FROM passkey_challenges') ||
        s.startsWith('UPDATE email_codes')
      ) {
        return { rows: [], rowCount: 0 };
      }
      throw new Error(`Unhandled SQL in test stub: ${s}`);
    },
  };
}

/** Cookie-aware browser that stops at the test redirect target. */
function createCimdBrowser() {
  /** @type {Map<string, { value: string, path: string }>} */
  const jar = new Map();
  /** @param {Response} res @param {string} url */
  const store = (res, url) => {
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(';').map((s) => s.trim());
      const i = pair.indexOf('=');
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      const path = attrs.find((a) => /^path=/i.test(a))?.slice(5) ?? new URL(url).pathname;
      if (value === '' || /expires=Thu, 01 Jan 1970/i.test(c)) jar.delete(name + path);
      else jar.set(name + path, { value: `${name}=${value}`, path });
    }
  };
  /** @param {string} url @param {RequestInit} [init] */
  async function go(url, init = {}) {
    for (let i = 0; i < 15; i++) {
      const pathname = new URL(url).pathname;
      const cookie = [...jar.values()]
        .filter((c) => pathname.startsWith(c.path))
        .map((c) => c.value)
        .join('; ');
      const res = await fetch(url, {
        ...init,
        redirect: 'manual',
        headers: { ...init.headers, cookie },
      });
      store(res, url);
      const loc = res.headers.get('location');
      if (loc) {
        const next = new URL(loc, url).href;
        if (next.startsWith(CIMD_REDIRECT) || next.startsWith(CIMD_REDIRECT_REG)) {
          return { res, finalUrl: next, body: '' };
        }
        url = next;
        init = {};
        continue;
      }
      return { res, finalUrl: url, body: await res.text() };
    }
    throw new Error('too many redirects');
  }
  return {
    go,
    post: (/** @type {string} */ url, /** @type {Record<string, string>} */ data = {}) =>
      go(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(data),
      }),
  };
}

/**
 * Start a provider with a fresh cache (CIMD documents are cached per provider) and one
 * registered first-party client.
 * @param {Record<string, unknown> | null} doc Document served for CIMD_DOC_URL, or null.
 */
async function startCimdProvider(doc) {
  const pool = createCimdPool();
  const keyPair = generateKey();
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const origin = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  const issuer = `${origin}/id`;
  const config = loadConfig({
    ISSUER: issuer,
    DATABASE_URL: 'postgres://localhost/unused',
    KEY_ENCRYPTION_SECRET: 'test-key-encryption-secret-0123456789',
    COOKIE_SECRETS: 'cookie-secret-0123',
    MCP_ENABLED: 'true',
    MCP_RESOURCE_URL: CIMD_RESOURCE,
  });
  const clients = [
    {
      client_id: CIMD_REGISTERED_ID,
      redirect_uris: [CIMD_REDIRECT_REG],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      first_party: true,
      always_include_groups: true,
      allow_anonymous: false,
      allowed_resources: [CIMD_RESOURCE],
    },
  ];
  const provider = createProvider({
    config,
    pool: /** @type {any} */ (pool),
    clients,
    jwks: { keys: [keyPair.priv] },
  });
  const app = express();
  const router = express.Router();
  router.use(
    createInteractionRouter({
      config,
      pool: /** @type {any} */ (pool),
      getProvider: () => provider,
      mailer: /** @type {any} */ ({ sendCode: async () => {} }),
    }),
  );
  // Test-only helper route: signs in CIMD_STAFF_USER_ID through the normal finishLogin path.
  router.post('/interaction/:uid/test-staff-login', async (req, res) => {
    await provider.interactionFinished(
      req,
      res,
      { login: { accountId: CIMD_STAFF_USER_ID } },
      { mergeWithLastSubmission: false },
    );
  });
  router.use(provider.callback());
  app.use('/id', router);
  server.on('request', app);
  cimdDocument = doc;
  return {
    issuer,
    origin,
    /** Sign the browser in through the registered first-party client. */
    async signIn(/** @type {ReturnType<typeof createCimdBrowser>} */ b) {
      const { url } = buildAuthUrl(issuer, CIMD_REGISTERED_ID);
      const page = await b.go(url);
      const path = interactionPath(page.body);
      expect(path, page.body).toBeTruthy();
      const done = await b.post(`${origin}${path}/test-staff-login`, {});
      expect(done.finalUrl).toMatch(new RegExp(`^${CIMD_REDIRECT_REG}`));
    },
    close: () => new Promise((r) => server.close(() => r(undefined))),
  };
}

describe('CIMD operator-only client metadata', () => {
  beforeEach(() => {
    realFetch = globalThis.fetch;
    globalThis.fetch = /** @type {typeof fetch} */ (
      async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === CIMD_DOC_URL && cimdDocument) {
          return new Response(JSON.stringify(cimdDocument), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
        throw new Error(`unexpected outbound fetch in test: ${url}`);
      }
    );
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    cimdDocument = null;
  });

  /** @param {Record<string, unknown>} extra */
  function documentWith(extra) {
    return {
      client_id: CIMD_DOC_URL,
      client_name: 'Example client',
      redirect_uris: [CIMD_REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      ...extra,
    };
  }

  for (const [key, value] of Object.entries(OPERATOR_VALUES)) {
    it(`refuses a metadata document that sets operator-only ${key}`, async () => {
      const srv = await startCimdProvider(documentWith({ [key]: value }));
      try {
        const b = createCimdBrowser();
        await srv.signIn(b);
        const { url } = buildAuthUrl(srv.issuer, CIMD_DOC_URL, {
          prompt: 'none',
          resource: CIMD_RESOURCE,
        });
        const page = await b.go(url);
        expect(new URL(page.finalUrl).searchParams.get('code')).toBeNull();
        expect(page.res.status).toBeGreaterThanOrEqual(300);
        expect(page.body).toContain('Restrict operator-only client metadata');
      } finally {
        await srv.close();
      }
    });
  }

  it('lets a metadata document without operator-only keys reach consent', async () => {
    const srv = await startCimdProvider(documentWith({}));
    try {
      const b = createCimdBrowser();
      await srv.signIn(b);
      const { url } = buildAuthUrl(srv.issuer, CIMD_DOC_URL, {
        prompt: 'none',
        resource: CIMD_RESOURCE,
      });
      const page = await b.go(url);
      const params = new URL(page.finalUrl).searchParams;
      expect(params.get('code')).toBeNull();
      expect(params.get('error')).toBe('consent_required');
    } finally {
      await srv.close();
    }
  });

  it('still issues a code to a registered first-party client', async () => {
    const srv = await startCimdProvider(null);
    try {
      const b = createCimdBrowser();
      await srv.signIn(b);
      const { url } = buildAuthUrl(srv.issuer, CIMD_REGISTERED_ID, {
        prompt: 'none',
        resource: CIMD_RESOURCE,
      });
      const page = await b.go(url);
      expect(new URL(page.finalUrl).searchParams.get('code')).toBeTruthy();
    } finally {
      await srv.close();
    }
  });
});
