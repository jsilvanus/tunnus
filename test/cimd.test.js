import { describe, expect, it } from 'vitest';
import http from 'node:http';
import { once } from 'node:events';
import { loadConfig } from '../src/config.js';
import { generateKey } from '../src/oidc/keys.js';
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
    expect(resolver({}, 'https://other.example.org/mcp', null)).toBeUndefined();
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
