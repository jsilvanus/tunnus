import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { browser, REDIRECT, signInThrough, startTunnus } from './helpers/harness.js';
import { createTokenVerifier } from '../src/client/verifyToken.js';
import { createServiceTokenSource } from '../src/client/serviceToken.js';

const STT = 'https://relay.example.org/api/v1/stt';
const OTHER = 'https://relay.example.org/api/v1/other';

const CLIENTS = [
  {
    client_id: 'rp',
    client_secret: 'rp-secret',
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: 'client_secret_post',
    first_party: true,
  },
  {
    client_id: 'saarnavideo',
    client_secret: 'saarnavideo-secret-0123456789abcdef0123',
    grant_types: ['client_credentials'],
    scope: 'stt:use',
    allowed_resources: [STT],
  },
  {
    client_id: 'reader',
    client_secret: 'reader-secret-0123456789abcdef0123456',
    grant_types: ['client_credentials'],
    scope: 'stt:read',
    allowed_resources: [STT],
  },
];

describe('client credentials for service clients', () => {
  /** @type {Awaited<ReturnType<typeof startTunnus>>} */
  let t;
  beforeAll(async () => {
    t = await startTunnus({ schema: 'tunnus_service_clients_test', clients: CLIENTS });
  });
  afterAll(async () => {
    await t.close();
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
  const decode = (/** @type {string} */ jwt) =>
    JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));

  it('issues a short-lived JWT for the allowed resource and scope, without user claims', async () => {
    const r = await token('saarnavideo', CLIENTS[1].client_secret, {
      resource: STT,
      scope: 'stt:use',
    });
    expect(r.status).toBe(200);
    expect(r.body.scope).toBe('stt:use');
    expect(r.body.expires_in).toBeLessThanOrEqual(600);
    const claims = decode(r.body.access_token);
    expect(claims).toMatchObject({
      iss: t.issuer,
      aud: STT,
      scope: 'stt:use',
      client_id: 'saarnavideo',
    });
    expect(claims.groups).toBeUndefined();
    expect(claims.email).toBeUndefined();
  });

  it('uses the only allowed resource when none is asked for', async () => {
    const r = await token('saarnavideo', CLIENTS[1].client_secret, { scope: 'stt:use' });
    expect(r.status).toBe(200);
    expect(decode(r.body.access_token).aud).toBe(STT);
  });

  it('refuses a resource the client does not list', async () => {
    const r = await token('saarnavideo', CLIENTS[1].client_secret, {
      resource: OTHER,
      scope: 'stt:use',
    });
    expect(r.status).toBe(400);
  });

  it('refuses a scope the client does not list', async () => {
    const r = await token('saarnavideo', CLIENTS[1].client_secret, {
      resource: STT,
      scope: 'stt:admin',
    });
    expect(r.status).toBe(400);
    const mcp = await token('saarnavideo', CLIENTS[1].client_secret, {
      resource: STT,
      scope: 'stt:use groups',
    });
    expect(mcp.status).toBe(400);
  });

  it('refuses a wrong secret', async () => {
    const r = await token('saarnavideo', 'wrong-secret-wrong-secret-wrong-sec', {
      resource: STT,
      scope: 'stt:use',
    });
    expect(r.status).toBe(401);
  });

  it('refuses the grant to a client that is not a service client', async () => {
    const r = await token('rp', 'rp-secret', { resource: STT, scope: 'stt:use' });
    expect([400, 401]).toContain(r.status);
    expect(r.body.access_token).toBeUndefined();
  });

  it('verifies end to end with the shared helpers', async () => {
    const source = createServiceTokenSource({
      tunnusUrl: t.issuer,
      clientId: 'saarnavideo',
      clientSecret: CLIENTS[1].client_secret,
    });
    const entry = {
      auth: { type: 'oidc', resource: STT, scope: 'stt:use', grant: 'client_credentials' },
    };
    const jwt = await source.getToken(entry);
    expect(await source.getToken(entry)).toBe(jwt); // cached

    const verify = createTokenVerifier({ issuer: t.issuer, audience: STT, scope: 'stt:use' });
    const ok = await verify(jwt);
    expect(ok).toMatchObject({ ok: true, clientId: 'saarnavideo', sub: 'saarnavideo' });

    // the same token is not good for another audience or scope
    const wrongAud = createTokenVerifier({ issuer: t.issuer, audience: OTHER, scope: 'stt:use' });
    expect(await wrongAud(jwt)).toEqual({ ok: false, reason: 'bad_audience' });
    const wrongScope = createTokenVerifier({ issuer: t.issuer, audience: STT, scope: 'stt:admin' });
    expect(await wrongScope(jwt)).toEqual({ ok: false, reason: 'missing_scope' });
  });

  it('never puts a service scope in a person token', async () => {
    const b = browser();
    const { page, verifier, state } = await t.startAuth(b, {
      scope: 'openid email profile stt:use',
    });
    const done = await signInThrough(
      t,
      b,
      /** @type {string} */ (t.interactionPath(page.body)),
      'person.stt@example.org',
    );
    const tokens = await t.exchange(done.finalUrl, verifier, state);
    expect(String(tokens.scope ?? '')).not.toContain('stt:');
  });
});
