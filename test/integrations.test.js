import { describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';
import { once } from 'node:events';
import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { deriveSubkey, encryptWithKey } from '../src/oidc/keys.js';
import { generateKey } from '../src/oidc/keys.js';
import { createIntegrationsRouter } from '../src/web/integrations.js';
import { IntegrationError, validateIntegrationInput } from '../src/integrations/store.js';

/**
 * @param {any} app
 * @param {string} path
 * @param {{ method?: string, headers?: Record<string, string>, body?: any }} [options]
 */
async function request(app, path, { method = 'GET', headers = {}, body } = {}) {
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const reqHeaders = { ...headers };
    let reqBody;
    if (body !== undefined) {
      reqHeaders['content-type'] = 'application/json';
      reqBody = JSON.stringify(body);
    }
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: reqHeaders,
      body: reqBody,
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    return { status: res.status, body: parsed };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/**
 * @param {{ priv: any, kid: string, issuer: string, sub: string, clientId?: string }} opts
 */
function signUserJwt({ priv, kid, issuer, sub, clientId }) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString(
    'base64url',
  );
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: issuer,
      sub,
      ...(clientId ? { azp: clientId } : {}),
      iat: now,
      exp: now + 300,
    }),
  ).toString('base64url');
  const sig = sign(
    'sha256',
    Buffer.from(`${header}.${payload}`),
    createPrivateKey({ key: priv, format: 'jwk' }),
  ).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

describe('Connected-Integrations Validation & API', () => {
  const keyEncryptionSecret = 'test-secret-at-least-32-chars-long-12345';
  const clientSecretKey = deriveSubkey(keyEncryptionSecret, 'client-secret');
  const { kid, priv, pub } = generateKey();
  const issuer = 'https://id.example.org';

  it('rejects credential or secret keys in integration metadata', () => {
    expect(() =>
      validateIntegrationInput({
        provider: 'helmet',
        metadata: { access_token: 'secret-token' },
      }),
    ).toThrowError(IntegrationError);

    expect(() =>
      validateIntegrationInput({
        provider: 'helmet',
        metadata: { nested: { refresh_token: 'secret-rt' } },
      }),
    ).toThrowError(IntegrationError);

    expect(() =>
      validateIntegrationInput({
        provider: 'INVALID PROVIDER!',
      }),
    ).toThrowError(IntegrationError);
  });

  it('enforces client auth, verified user sub, and CRUD lifecycle', async () => {
    /** @type {Map<string, any>} */
    const rows = new Map();
    const mockClients = {
      'mcp-gateway': {
        client_id: 'mcp-gateway',
        metadata: {},
        secret_enc: encryptWithKey('gw-secret', clientSecretKey),
        disabled: false,
      },
      'other-client': {
        client_id: 'other-client',
        metadata: {},
        secret_enc: encryptWithKey('other-secret', clientSecretKey),
        disabled: false,
      },
    };

    const pool = /** @type {any} */ ({
      async query(/** @type {string} */ sql, /** @type {any[]} */ params = []) {
        if (sql.includes('FROM oidc_clients WHERE client_id = $1')) {
          const c = mockClients[/** @type {keyof typeof mockClients} */ (params[0])];
          return { rows: c ? [c] : [] };
        }
        if (sql.includes('INSERT INTO audit_events')) {
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO connected_integrations')) {
          const [
            userId,
            clientId,
            provider,
            connectionRef,
            accountLabel,
            status,
            manageUrl,
            metaJson,
          ] = params;
          const key = `${userId}:${clientId}:${provider}:${connectionRef}`;
          const existed = rows.has(key);
          const now = new Date();
          const rec = {
            id: existed ? rows.get(key).id : randomUUID(),
            user_id: userId,
            client_id: clientId,
            provider,
            connection_ref: connectionRef,
            account_label: accountLabel,
            status,
            manage_url: manageUrl,
            metadata: JSON.parse(metaJson),
            created_at: existed ? rows.get(key).created_at : now,
            updated_at: now,
            created: !existed,
          };
          rows.set(key, rec);
          return { rows: [rec] };
        }
        if (sql.includes('DELETE FROM connected_integrations WHERE id = $1')) {
          const [id, userId, clientId] = params;
          for (const [k, r] of rows.entries()) {
            if (r.id === id && r.user_id === userId && r.client_id === clientId) {
              rows.delete(k);
              return { rows: [{ id: r.id, provider: r.provider }], rowCount: 1 };
            }
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('FROM connected_integrations')) {
          const [userId, clientId] = params;
          const matched = Array.from(rows.values()).filter(
            (r) => r.user_id === userId && (!clientId || r.client_id === clientId),
          );
          return { rows: matched };
        }
        return { rows: [] };
      },
    });

    const app = express();
    app.use(
      createIntegrationsRouter({
        pool,
        issuer,
        keyEncryptionSecret,
        fetchJwks: async () => ({ keys: [pub] }),
      }),
    );

    const userJwt = signUserJwt({ priv, kid, issuer, sub: 'user-1', clientId: 'mcp-gateway' });
    const headers = {
      'X-Client-Id': 'mcp-gateway',
      'X-Client-Secret': 'gw-secret',
      Authorization: `Bearer ${userJwt}`,
    };

    // Rejects spoofing another user's sub in body
    const spoofRes = await request(app, '/api/v1/integrations', {
      method: 'PUT',
      headers,
      body: { provider: 'helmet', sub: 'user-2' },
    });
    expect(spoofRes.status).toBe(403);

    // Rejects token-client mismatch
    const mismatchRes = await request(app, '/api/v1/integrations', {
      method: 'GET',
      headers: {
        'X-Client-Id': 'other-client',
        'X-Client-Secret': 'other-secret',
        Authorization: `Bearer ${userJwt}`,
      },
    });
    expect(mismatchRes.status).toBe(403);

    // Creates integration
    const putRes = await request(app, '/api/v1/integrations', {
      method: 'PUT',
      headers,
      body: {
        provider: 'helmet',
        connection_ref: 'card-1',
        account_label: 'Helmet ****1234',
        status: 'active',
        manage_url: 'https://gateway.example.org/integrations/helmet',
      },
    });
    expect(putRes.status).toBe(201);
    expect(putRes.body.provider).toBe('helmet');
    expect(putRes.body.user_id).toBe('user-1');
    expect(putRes.body.client_id).toBe('mcp-gateway');

    // Lists integration
    const listRes = await request(app, '/api/v1/integrations', { headers });
    expect(listRes.status).toBe(200);
    expect(listRes.body.integrations).toHaveLength(1);

    // Deletes integration
    const delRes = await request(app, `/api/v1/integrations/${putRes.body.id}`, {
      method: 'DELETE',
      headers,
    });
    expect(delRes.status, JSON.stringify(delRes.body)).toBe(204);
  });
});
