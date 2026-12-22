import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { verifyMcpJwt } from '../src/mcp/oauth.js';
import { generateKey } from '../src/oidc/keys.js';
import { createProvider } from '../src/oidc/provider.js';
import { createInteractionRouter } from '../src/web/interactions.js';
import { validateMetadata, validateWithOidcProvider } from '../src/clients/validate.js';

const REDIRECT = 'https://mcp.example.org/cb';
const RESOURCE = 'https://mcp.example.org/mcp';
const STAFF_USER_ID = '11111111-1111-4111-8111-111111111111';

/**
 * Minimal in-memory pg Pool stub supporting oidc_payloads, users, audit_events, and email_codes
 * so full OIDC + interaction flows can run in unit tests without PostgreSQL.
 */
function createInMemoryPool() {
  /** @type {Map<string, { type: string, id: string, payload: any, grant_id: string | null, uid: string | null, user_code: string | null, expires_at: Date | null, consumed_at: Date | null }>} */
  const payloads = new Map();
  /** @type {any[]} */
  const auditEvents = [];
  /** @type {string[]} */
  const userUpdates = [];

  const key = (/** @type {string} */ type, /** @type {string} */ id) => `${type}:${id}`;
  const isLive = (/** @type {any} */ r) => !r.expires_at || r.expires_at > new Date();

  const pool = {
    auditEvents,
    userUpdates,
    payloads,
    /** @param {string} sql @param {any[]} [params] */
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();

      if (s.startsWith('INSERT INTO oidc_payloads')) {
        const [type, id, payload, grantId, uid, userCode, expiresAt] = params;
        const k = key(type, id);
        const prev = payloads.get(k);
        payloads.set(k, {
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
        return { rows: r && isLive(r) ? [{ payload: r.payload, consumed_at: r.consumed_at }] : [] };
      }

      if (
        s.startsWith('SELECT payload, consumed_at FROM oidc_payloads WHERE type = $1 AND uid = $2')
      ) {
        const found = [...payloads.values()].find(
          (r) => r.type === params[0] && r.uid === params[1] && isLive(r),
        );
        return { rows: found ? [{ payload: found.payload, consumed_at: found.consumed_at }] : [] };
      }

      if (
        s.startsWith(
          'SELECT payload, consumed_at FROM oidc_payloads WHERE type = $1 AND user_code = $2',
        )
      ) {
        const found = [...payloads.values()].find(
          (r) => r.type === params[0] && r.user_code === params[1] && isLive(r),
        );
        return { rows: found ? [{ payload: found.payload, consumed_at: found.consumed_at }] : [] };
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

      if (s.startsWith('INSERT INTO audit_events')) {
        auditEvents.push({
          actorUserId: params[0],
          action: params[1],
          targetType: params[2],
          targetId: params[3],
          ip: params[4],
          details: params[5],
        });
        return { rows: [], rowCount: 1 };
      }

      if (s.includes('FROM users u')) {
        if (params[0] === STAFF_USER_ID) {
          return {
            rows: [
              {
                id: STAFF_USER_ID,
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
        return { rows: [] };
      }

      if (s.startsWith('UPDATE users')) {
        userUpdates.push(String(params[0]));
        return { rows: [], rowCount: 1 };
      }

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
  return pool;
}

/** Simple cookie-aware fetch helper that stops at REDIRECT. */
function makeBrowser() {
  /** @type {Map<string, { value: string, path: string }>} */
  const jar = new Map();
  const store = (/** @type {Response} */ res, /** @type {string} */ url) => {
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
  /**
   * @param {string} url
   * @param {RequestInit} [init]
   */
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
        if (next.startsWith(REDIRECT)) return { res, finalUrl: next, body: '' };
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
    cookies: () => [...jar.values()].map((c) => c.value),
  };
}

/** @param {string} baseUrl @param {string} clientId */
function buildAuthUrl(baseUrl, clientId, extra = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('hex');
  const url = new URL(`${baseUrl}/auth`);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', REDIRECT);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile groups mcp');
  url.searchParams.set('resource', RESOURCE);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
  return { url: url.href, verifier, state };
}

/** @param {string} body */
function interactionPath(body) {
  return /action="([^"]*\/interaction\/[^/"]+)\//.exec(body)?.[1];
}

describe('allow_anonymous client validation', () => {
  it('accepts allow_anonymous on authorization_code clients and rejects it on service-only clients', async () => {
    const cleaned = validateMetadata({
      redirect_uris: [REDIRECT],
      allow_anonymous: true,
    });
    expect(cleaned.allow_anonymous).toBe(true);

    await expect(
      validateWithOidcProvider({
        client_id: 'svc-anon',
        grant_types: ['client_credentials'],
        token_endpoint_auth_method: 'client_secret_basic',
        scope: 'print:submit',
        allowed_resources: [RESOURCE],
        allow_anonymous: true,
      }),
    ).rejects.toThrow(/allow_anonymous/);
  });
});

describe('anonymous vs staff OIDC login flow', () => {
  /** @type {http.Server} */
  let server;
  let issuer = '';
  let origin = '';
  /** @type {ReturnType<typeof createInMemoryPool>} */
  let pool;
  /** @type {ReturnType<typeof generateKey>} */
  let keyPair;

  beforeAll(async () => {
    pool = createInMemoryPool();
    keyPair = generateKey();
    server = http.createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
    const port = /** @type {any} */ (server.address()).port;
    origin = `http://127.0.0.1:${port}`;
    issuer = `${origin}/id`;

    const config = loadConfig({
      ISSUER: issuer,
      DATABASE_URL: 'postgres://localhost/unused',
      KEY_ENCRYPTION_SECRET: 'test-key-encryption-secret-0123456789',
      COOKIE_SECRETS: 'cookie-secret-0123',
      MCP_ENABLED: 'true',
      RATE_LIMIT_ANON_PER_IP_PER_MINUTE: '5',
      RATE_LIMIT_ANON_IP_RETENTION_SECONDS: '60',
    });

    const clients = [
      {
        client_id: 'staff-only',
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        first_party: true,
        always_include_groups: true,
        allow_anonymous: false,
        allowed_resources: [RESOURCE],
      },
      {
        client_id: 'public-mcp',
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        first_party: true,
        always_include_groups: true,
        allow_anonymous: true,
        allowed_resources: [RESOURCE],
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
    // Test-only helper route to sign in as STAFF_USER_ID through the normal finishLogin path.
    router.post('/interaction/:uid/test-staff-login', async (req, res) => {
      await provider.interactionFinished(
        req,
        res,
        { login: { accountId: STAFF_USER_ID } },
        { mergeWithLastSubmission: false },
      );
    });
    router.use(provider.callback());
    app.use('/id', router);
    server.on('request', app);
  });

  afterAll(async () => {
    await new Promise((r) => server.close(() => r(undefined)));
  });

  /** @param {string} finalUrl @param {string} verifier @param {string} clientId */
  async function exchangeCode(finalUrl, verifier, clientId) {
    const code = new URL(finalUrl).searchParams.get('code');
    expect(code).toBeTruthy();
    const res = await fetch(`${issuer}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: /** @type {string} */ (code),
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: verifier,
        resource: RESOURCE,
      }),
    });
    expect(res.status).toBe(200);
    return res.json();
  }

  it('does not offer anonymous UI and rejects POST /anonymous for allow_anonymous: false', async () => {
    const b = makeBrowser();
    const { url } = buildAuthUrl(issuer, 'staff-only');
    const page = await b.go(url);
    expect(page.res.status).toBe(200);
    expect(page.body).not.toContain('Continue anonymous');
    expect(page.body).not.toContain('/anonymous');

    const path = interactionPath(page.body);
    expect(path).toBeTruthy();
    const forbidden = await b.post(`${origin}${path}/anonymous`, {});
    expect(forbidden.res.status).toBe(403);
  });

  it('issues an anonymous access token with anonymous: true, amr, and no email/groups without mutating session', async () => {
    const b = makeBrowser();
    const { url, verifier } = buildAuthUrl(issuer, 'public-mcp');
    const page = await b.go(url);
    expect(page.res.status).toBe(200);
    expect(page.body).toContain('Continue anonymous');

    const path = interactionPath(page.body);
    const done = await b.post(`${origin}${path}/anonymous`, {});
    expect(done.finalUrl, done.body).toMatch(/^https:\/\/mcp\.example\.org\/cb/);

    // No browser session cookie should be attached for the anonymous flow.
    const sessionCookies = b.cookies().filter((c) => c.startsWith('_session='));
    expect(sessionCookies).toHaveLength(0);

    // Audit event must have actorUserId: null and ip: null.
    const anonAudit = pool.auditEvents.findLast((e) => e.action === 'signin_anonymous');
    expect(anonAudit).toEqual({
      actorUserId: null,
      action: 'signin_anonymous',
      targetType: 'client',
      targetId: 'public-mcp',
      ip: null,
      details: { anonymous: true },
    });

    const tokenResponse = await exchangeCode(done.finalUrl, verifier, 'public-mcp');
    const verified = await verifyMcpJwt({
      token: tokenResponse.access_token,
      issuer,
      audience: RESOURCE,
      getJwks: async () => ({ keys: [keyPair.pub] }),
    });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;

    expect(verified.sub.startsWith('anon:')).toBe(true);
    expect(verified.claims.anonymous).toBe(true);
    expect(verified.claims.amr).toEqual(['anonymous']);
    expect(verified.claims.email).toBeUndefined();
    expect(verified.claims.email_verified).toBeUndefined();
    expect(verified.claims.name).toBeUndefined();
    expect(verified.claims.groups).toBeUndefined();
    const grantedScopes = String(verified.claims.scope ?? '').split(' ');
    expect(grantedScopes).toContain('mcp');
    expect(grantedScopes).not.toContain('email');
    expect(grantedScopes).not.toContain('profile');
    expect(grantedScopes).not.toContain('groups');

    // No user row updates were attempted for anon:<id>.
    expect(pool.userUpdates.some((id) => id.startsWith('anon:'))).toBe(false);
  });

  it('preserves an existing staff session when choosing Continue anonymous, and issues normal staff claims on Login with Tunnus', async () => {
    const b = makeBrowser();

    // 1. Sign in as staff user on staff-only client.
    const staffAuth = buildAuthUrl(issuer, 'staff-only');
    const staffPage = await b.go(staffAuth.url);
    const staffPath = interactionPath(staffPage.body);
    const staffDone = await b.post(`${origin}${staffPath}/test-staff-login`, {});
    expect(staffDone.finalUrl.startsWith(REDIRECT)).toBe(true);
    const staffTokens = await exchangeCode(staffDone.finalUrl, staffAuth.verifier, 'staff-only');
    const staffVerified = await verifyMcpJwt({
      token: staffTokens.access_token,
      issuer,
      audience: RESOURCE,
      getJwks: async () => ({ keys: [keyPair.pub] }),
    });
    expect(staffVerified.ok).toBe(true);
    if (!staffVerified.ok) return;
    expect(staffVerified.sub).toBe(STAFF_USER_ID);
    expect(staffVerified.claims.anonymous).toBeUndefined();
    expect(staffVerified.claims.email).toBe('staff@example.org');
    expect(staffVerified.claims.groups).toEqual(['all', 'staff']);

    // 2. Visit public-mcp with the same browser: continuePage should show BOTH "Continue as Staff User" and "Continue anonymous".
    const anonAuth = buildAuthUrl(issuer, 'public-mcp');
    const continueHtml = await b.go(anonAuth.url);
    expect(continueHtml.body).toContain('Continue as Staff User');
    expect(continueHtml.body).toContain('Continue anonymous');

    const anonPath = interactionPath(continueHtml.body);
    const anonDone = await b.post(`${origin}${anonPath}/anonymous`, {});
    expect(anonDone.finalUrl.startsWith(REDIRECT)).toBe(true);
    const anonTokens = await exchangeCode(anonDone.finalUrl, anonAuth.verifier, 'public-mcp');
    const anonVerified = await verifyMcpJwt({
      token: anonTokens.access_token,
      issuer,
      audience: RESOURCE,
      getJwks: async () => ({ keys: [keyPair.pub] }),
    });
    expect(anonVerified.ok).toBe(true);
    if (!anonVerified.ok) return;
    expect(anonVerified.sub.startsWith('anon:')).toBe(true);
    expect(anonVerified.claims.anonymous).toBe(true);
    expect(anonVerified.claims.email).toBeUndefined();
    expect(anonVerified.claims.groups).toBeUndefined();

    // 3. Subsequent visit to staff-only must STILL have the intact staff session ("Continue as Staff User").
    const afterAuth = buildAuthUrl(issuer, 'staff-only');
    const afterPage = await b.go(afterAuth.url);
    expect(afterPage.body).toContain('Continue as Staff User');
  });

  it('rate-limits excessive POST /anonymous requests per IP with 429', async () => {
    const b = makeBrowser();
    // Capacity in test config is 5/min; we already made 2 successful anonymous POSTs above, so 4 more will hit 429.
    let got429 = false;
    for (let i = 0; i < 6; i++) {
      const { url } = buildAuthUrl(issuer, 'public-mcp');
      const page = await b.go(url);
      const path = interactionPath(page.body);
      const res = await b.post(`${origin}${path}/anonymous`, {});
      if (res.res.status === 429) {
        got429 = true;
        expect(Number(res.res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
        break;
      }
    }
    expect(got429).toBe(true);
  });
});
