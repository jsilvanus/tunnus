import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign as nodeSign,
} from 'node:crypto';
import { startAdmin } from './helpers/admin.js';
import { REDIRECT } from './helpers/harness.js';
import { createTokenVerifier } from '../src/client/verifyToken.js';
import { createServiceTokenSource, generateServiceKeyPair } from '../src/client/serviceToken.js';
import { syncFromFile } from '../src/clients/store.js';

const STT = 'https://relay.example.org/api/v1/stt';
const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const SECRET = 'secret-client-secret-0123456789abcdef0123';
const TO_SECRET_OLD = 'tosecret-old-secret-0123456789abcdef';
const TO_SECRET_NEW = 'tosecret-new-secret-0123456789abcdef';

/** @param {string} s */
const b64url = (s) => Buffer.from(s).toString('base64url');

/**
 * An Ed25519 key pair as a private JWK (with kid) and its public JWK (kid, no d).
 * @param {string} kid
 */
function ed25519(kid) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateJwk: { ...privateKey.export({ format: 'jwk' }), kid },
    publicJwk: { ...publicKey.export({ format: 'jwk' }), kid },
    privateKey,
  };
}

describe('service clients with a key pair (private_key_jwt)', () => {
  /** @type {Awaited<ReturnType<typeof startAdmin>>} */
  let t;
  /** @type {Awaited<ReturnType<typeof generateServiceKeyPair>>} */
  let ec;
  /** @type {Awaited<ReturnType<typeof generateServiceKeyPair>>} */
  let ec2;
  /** @type {ReturnType<typeof ed25519>} */
  let ed;
  /** @type {Awaited<ReturnType<typeof generateServiceKeyPair>>} */
  let rot1;
  /** @type {Awaited<ReturnType<typeof generateServiceKeyPair>>} */
  let rot2;
  /** @type {import('node:crypto').KeyObject} */
  let wrongPrivate;

  beforeAll(async () => {
    ec = await generateServiceKeyPair({ kid: 'ec-1' });
    ec2 = await generateServiceKeyPair({ kid: 'ec-2' });
    ed = ed25519('ed-1');
    rot1 = await generateServiceKeyPair({ kid: 'r1' });
    rot2 = await generateServiceKeyPair({ kid: 'r2' });
    wrongPrivate = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    t = await startAdmin({
      schema: 'tunnus_service_keys_test',
      clients: [
        {
          client_id: 'rp',
          client_secret: 'rp-secret',
          redirect_uris: [REDIRECT],
          token_endpoint_auth_method: 'client_secret_post',
          first_party: true,
        },
        {
          client_id: 'secretsvc',
          client_secret: SECRET,
          grant_types: ['client_credentials'],
          scope: 'stt:use',
          allowed_resources: [STT],
        },
        {
          client_id: 'keysvc',
          token_endpoint_auth_method: 'private_key_jwt',
          grant_types: ['client_credentials'],
          scope: 'stt:use',
          allowed_resources: [STT],
          jwks: ec.publicJwks,
        },
        {
          client_id: 'edsvc',
          token_endpoint_auth_method: 'private_key_jwt',
          grant_types: ['client_credentials'],
          scope: 'stt:use',
          allowed_resources: [STT],
          jwks: { keys: [ed.publicJwk] },
        },
        {
          client_id: 'rotsvc',
          token_endpoint_auth_method: 'private_key_jwt',
          grant_types: ['client_credentials'],
          scope: 'stt:use',
          allowed_resources: [STT],
          jwks: { keys: [rot1.publicJwks.keys[0], rot2.publicJwks.keys[0]] },
        },
        {
          client_id: 'tosecret',
          token_endpoint_auth_method: 'client_secret_basic',
          client_secret: TO_SECRET_OLD,
          grant_types: ['client_credentials'],
          scope: 'stt:use',
          allowed_resources: [STT],
        },
        {
          client_id: 'disabledsvc',
          token_endpoint_auth_method: 'private_key_jwt',
          grant_types: ['client_credentials'],
          scope: 'stt:use',
          allowed_resources: [STT],
          jwks: ec2.publicJwks,
        },
      ],
    });
    // Seeded from CLIENTS_FILE: the admin API refuses to change a file-managed client until adopted.
    for (const id of ['rp', 'keysvc', 'rotsvc', 'tosecret', 'disabledsvc']) {
      const adopted = await t.api('POST', `/clients/${id}/adopt`);
      expect(adopted.status, id).toBe(200);
    }
  });
  afterAll(async () => {
    await t.close();
  });

  /** @param {string} clientId @param {Record<string, string>} [extra] */
  const exchange = async (clientId, extra = {}) => {
    const res = await fetch(`${t.issuer}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        resource: STT,
        scope: 'stt:use',
        ...extra,
      }),
    });
    return { status: res.status, body: /** @type {any} */ (await res.json()) };
  };

  /** @param {string} assertion */
  const withAssertion = (assertion) =>
    exchange('keysvc', { client_assertion_type: JWT_BEARER, client_assertion: assertion });

  /**
   * Build and sign a client assertion. `sign` gets the signing input and returns the signature.
   * @param {{ header: Record<string, unknown>, claims: Record<string, unknown>, sign?: (input: string) => string }} parts
   */
  const jws = ({ header, claims, sign }) => {
    const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
    return `${input}.${sign ? sign(input) : ''}`;
  };

  /**
   * @param {string} clientId
   * @param {Record<string, unknown>} [over]
   */
  const claimsFor = (clientId, over = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: clientId,
      sub: clientId,
      aud: t.issuer,
      jti: randomUUID(),
      iat: now,
      exp: now + 60,
      ...over,
    };
  };

  /**
   * An ES256 assertion signed with a private JWK (or an explicit key object).
   * @param {{ privateJwk: Record<string, any>, kid?: string, claims: Record<string, unknown>, key?: import('node:crypto').KeyObject }} o
   */
  const es256 = ({ privateJwk, kid = privateJwk.kid, claims, key }) => {
    const priv = key ?? createPrivateKey({ key: privateJwk, format: 'jwk' });
    return jws({
      header: { alg: 'ES256', kid, typ: 'JWT' },
      claims,
      sign: (input) =>
        nodeSign('sha256', Buffer.from(input), { key: priv, dsaEncoding: 'ieee-p1363' }).toString(
          'base64url',
        ),
    });
  };

  /**
   * @param {unknown} body
   */
  const refused = (body) => {
    expect(body).toMatchObject({ error: 'invalid_client' });
    expect(/** @type {any} */ (body).access_token).toBeUndefined();
  };

  it('issues a token to an ES256 key client through createServiceTokenSource that the verifier accepts', async () => {
    const source = createServiceTokenSource({
      tunnusUrl: t.issuer,
      clientId: 'keysvc',
      privateKey: ec.privateKey,
    });
    const jwt = await source.getToken({ resource: STT, scope: 'stt:use' });
    expect(await source.getToken({ resource: STT, scope: 'stt:use' })).toBe(jwt);
    const verify = createTokenVerifier({ issuer: t.issuer, audience: STT, scope: 'stt:use' });
    expect(await verify(jwt)).toMatchObject({ ok: true, clientId: 'keysvc', sub: 'keysvc' });
  });

  it('issues a token to an Ed25519 key client that the verifier accepts', async () => {
    const source = createServiceTokenSource({
      tunnusUrl: t.issuer,
      clientId: 'edsvc',
      privateKey: ed.privateJwk,
    });
    const jwt = await source.getToken({ resource: STT, scope: 'stt:use' });
    const verify = createTokenVerifier({ issuer: t.issuer, audience: STT, scope: 'stt:use' });
    expect(await verify(jwt)).toMatchObject({ ok: true, clientId: 'edsvc' });
  });

  it('refuses the same assertion a second time', async () => {
    const assertion = es256({ privateJwk: ec.privateKey, claims: claimsFor('keysvc') });
    expect((await withAssertion(assertion)).status).toBe(200);
    const again = await withAssertion(assertion);
    expect(again.status).toBe(401);
    refused(again.body);
  });

  it('refuses an assertion signed with another key', async () => {
    const r = await withAssertion(
      es256({ privateJwk: ec.privateKey, key: wrongPrivate, claims: claimsFor('keysvc') }),
    );
    expect(r.status).toBe(401);
    refused(r.body);
  });

  it('refuses an unknown kid', async () => {
    const r = await withAssertion(
      es256({ privateJwk: ec.privateKey, kid: 'nope', claims: claimsFor('keysvc') }),
    );
    expect(r.status).toBe(401);
    refused(r.body);
  });

  it('refuses an expired assertion', async () => {
    const now = Math.floor(Date.now() / 1000);
    const r = await withAssertion(
      es256({
        privateJwk: ec.privateKey,
        claims: claimsFor('keysvc', { iat: now - 300, exp: now - 200 }),
      }),
    );
    expect(r.status).toBe(401);
    refused(r.body);
  });

  it('refuses an assertion that expires more than 5 minutes ahead', async () => {
    const now = Math.floor(Date.now() / 1000);
    const r = await withAssertion(
      es256({ privateJwk: ec.privateKey, claims: claimsFor('keysvc', { exp: now + 900 }) }),
    );
    expect(r.status).toBe(401);
    refused(r.body);
    const ok = await withAssertion(
      es256({ privateJwk: ec.privateKey, claims: claimsFor('keysvc', { exp: now + 290 }) }),
    );
    expect(ok.status).toBe(200);
  });

  it('refuses an assertion without a jti', async () => {
    const claims = /** @type {Record<string, unknown>} */ (claimsFor('keysvc'));
    delete claims.jti;
    const r = await withAssertion(es256({ privateJwk: ec.privateKey, claims }));
    expect(r.status).toBe(401);
    refused(r.body);
  });

  it('refuses an assertion whose aud is not Tunnus', async () => {
    const r = await withAssertion(
      es256({
        privateJwk: ec.privateKey,
        claims: claimsFor('keysvc', { aud: 'https://other.example.org' }),
      }),
    );
    expect(r.status).toBe(401);
    refused(r.body);
  });

  it('refuses an assertion whose iss is not the client id', async () => {
    const r = await withAssertion(
      es256({ privateJwk: ec.privateKey, claims: claimsFor('keysvc', { iss: 'secretsvc' }) }),
    );
    expect(r.status).toBe(401);
    refused(r.body);
  });

  it('refuses alg none and HS256 keyed with the public key', async () => {
    const none = jws({
      header: { alg: 'none', kid: 'ec-1', typ: 'JWT' },
      claims: claimsFor('keysvc'),
    });
    const noneRes = await withAssertion(none);
    expect(noneRes.status).toBe(401);
    refused(noneRes.body);

    const publicPem = createPublicKey({ key: ec.publicJwks.keys[0], format: 'jwk' }).export({
      type: 'spki',
      format: 'pem',
    });
    const hs = jws({
      header: { alg: 'HS256', kid: 'ec-1', typ: 'JWT' },
      claims: claimsFor('keysvc'),
      sign: (input) => createHmac('sha256', publicPem).update(input).digest('base64url'),
    });
    const hsRes = await withAssertion(hs);
    expect(hsRes.status).toBe(401);
    refused(hsRes.body);
  });

  it('refuses an assertion for a client that has a secret instead of a key', async () => {
    const r = await exchange('secretsvc', {
      client_assertion_type: JWT_BEARER,
      client_assertion: es256({
        privateJwk: ec.privateKey,
        claims: claimsFor('secretsvc'),
      }),
    });
    expect(r.status).toBe(401);
    refused(r.body);
  });

  it('refuses a Basic secret for a key client, which has none', async () => {
    const basic = await fetch(`${t.issuer}/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from('keysvc:anything-at-all-0123456789abcdef').toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        resource: STT,
        scope: 'stt:use',
      }),
    });
    expect(basic.status).toBe(401);
  });

  it('refuses a disabled key client', async () => {
    const before = await t.api('PATCH', '/clients/disabledsvc', { body: { disabled: true } });
    expect(before.status).toBe(200);
    const r = await exchange('disabledsvc', {
      client_assertion_type: JWT_BEARER,
      client_assertion: es256({
        privateJwk: ec2.privateKey,
        claims: claimsFor('disabledsvc'),
      }),
    });
    expect(r.status).toBe(401);
    refused(r.body);
  });

  it('keeps both keys working while both are listed, and stops the removed one after PATCH', async () => {
    const mk = (/** @type {typeof rot1} */ pair) =>
      es256({ privateJwk: pair.privateKey, claims: claimsFor('rotsvc') });
    const send = (/** @type {string} */ a) =>
      exchange('rotsvc', { client_assertion_type: JWT_BEARER, client_assertion: a });
    expect((await send(mk(rot1))).status).toBe(200);
    expect((await send(mk(rot2))).status).toBe(200);

    const patch = await t.api('PATCH', '/clients/rotsvc', {
      body: { jwks: { keys: [rot2.publicJwks.keys[0]] } },
    });
    expect(patch.status).toBe(200);
    expect(patch.body.jwks.keys.map((/** @type {any} */ k) => k.kid)).toEqual(['r2']);
    const removed = await send(mk(rot1));
    expect(removed.status).toBe(401);
    refused(removed.body);
    expect((await send(mk(rot2))).status).toBe(200);
  });

  it('records only kid changes in the audit trail for a jwks change', async () => {
    const { rows } = await t.pool.query(
      `SELECT details FROM audit_events
        WHERE action = 'client.updated' AND target_id = 'rotsvc'
        ORDER BY id DESC LIMIT 1`,
    );
    expect(rows[0].details.jwks_kids).toEqual({ old: ['r1', 'r2'], new: ['r2'] });
    expect(JSON.stringify(rows[0].details)).not.toMatch(/"(x|y)"/);
  });

  it('switches a secret client to a key: the stored secret is deleted and the old secret stops working', async () => {
    const basic = (/** @type {string} */ secret) =>
      fetch(`${t.issuer}/token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: `Basic ${Buffer.from(`tosecret:${secret}`).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          resource: STT,
          scope: 'stt:use',
        }),
      });
    expect((await basic(TO_SECRET_OLD)).status).toBe(200);

    const pair = await generateServiceKeyPair({ kid: 'to-key' });
    const patch = await t.api('PATCH', '/clients/tosecret', {
      body: { token_endpoint_auth_method: 'private_key_jwt', jwks: pair.publicJwks },
    });
    expect(patch.status).toBe(200);
    const { rows } = await t.pool.query(
      'SELECT secret_enc, secret_set_at FROM oidc_clients WHERE client_id = $1',
      ['tosecret'],
    );
    expect(rows[0].secret_enc).toBeNull();
    expect(rows[0].secret_set_at).toBeNull();
    expect((await basic(TO_SECRET_OLD)).status).toBe(401);

    const assertion = es256({ privateJwk: pair.privateKey, claims: claimsFor('tosecret') });
    const ok = await exchange('tosecret', {
      client_assertion_type: JWT_BEARER,
      client_assertion: assertion,
    });
    expect(ok.status).toBe(200);
  });

  it('switching a key client back to a secret needs a PUT with a secret', async () => {
    const viaPatch = await t.api('PATCH', '/clients/tosecret', {
      body: { token_endpoint_auth_method: 'client_secret_basic' },
    });
    expect(viaPatch.status).toBe(400);
    expect(viaPatch.body.error.code).toBe('invalid_request');

    const viaPut = await t.api('PUT', '/clients/tosecret', {
      body: {
        token_endpoint_auth_method: 'client_secret_basic',
        grant_types: ['client_credentials'],
        scope: 'stt:use',
        allowed_resources: [STT],
        client_secret: TO_SECRET_NEW,
      },
    });
    expect(viaPut.status).toBe(200);
    expect(JSON.stringify(viaPut.body)).not.toContain(TO_SECRET_NEW);
    const sec = await fetch(`${t.issuer}/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`tosecret:${TO_SECRET_NEW}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        resource: STT,
        scope: 'stt:use',
      }),
    });
    expect(sec.status).toBe(200);
  });

  it('refuses rotate-secret and a client_secret for a key client', async () => {
    const rotate = await t.api('POST', '/clients/keysvc/secret', { body: {} });
    expect(rotate.status).toBe(400);
    const withSecret = await t.api('PUT', '/clients/keysvc', {
      body: {
        token_endpoint_auth_method: 'private_key_jwt',
        grant_types: ['client_credentials'],
        scope: 'stt:use',
        allowed_resources: [STT],
        jwks: ec.publicJwks,
        client_secret: 'keysvc-would-be-a-secret-0123456789abcdef',
      },
    });
    expect(withSecret.status).toBe(400);
  });

  it('refuses private_key_jwt for a sign-in client and jwks_uri anywhere', async () => {
    const signIn = await t.api('PUT', '/clients/rp', {
      body: {
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'private_key_jwt',
        jwks: ec.publicJwks,
      },
    });
    expect(signIn.status).toBe(400);
    const jwksUri = await t.api('PUT', '/clients/keysvc', {
      body: {
        token_endpoint_auth_method: 'private_key_jwt',
        grant_types: ['client_credentials'],
        scope: 'stt:use',
        allowed_resources: [STT],
        jwks_uri: 'https://relay.example.org/jwks.json',
      },
    });
    expect(jwksUri.status).toBe(400);
    expect(JSON.stringify(jwksUri.body)).toContain('jwks_uri');
  });

  it('does not let a key client self-register in discovery with a Basic secret', async () => {
    const res = await fetch(`${t.issuer}/api/v1/discovery/services/any-service`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        authorization: `Basic ${Buffer.from('keysvc:whatever-whatever-0123456789abcdef').toString('base64')}`,
      },
      body: '{}',
    });
    expect(res.status).toBe(401);
  });

  it('refuses a key client in CLIENTS_FILE that also carries a client_secret', async () => {
    await expect(
      syncFromFile(
        t.pool,
        [
          {
            client_id: 'filesvc',
            token_endpoint_auth_method: 'private_key_jwt',
            grant_types: ['client_credentials'],
            scope: 'stt:use',
            allowed_resources: [STT],
            jwks: ec.publicJwks,
            client_secret: 'file-secret-that-must-not-be-here-0123456789',
          },
        ],
        t.config.keyEncryptionSecret,
      ),
    ).rejects.toThrow(/no client_secret/);
  });
});
