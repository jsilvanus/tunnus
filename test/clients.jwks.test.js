import { describe, expect, it } from 'vitest';
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import {
  ClientError,
  serviceClientRuleDetails,
  validateJwks,
  validateMetadata,
} from '../src/clients/validate.js';
import { createServiceTokenSource, generateServiceKeyPair } from '../src/client/serviceToken.js';

/** @param {string} kid */
function ecPublic(kid) {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { ...publicKey.export({ format: 'jwk' }), kid };
}

/** @param {string} kid */
function edPublic(kid) {
  const { publicKey } = generateKeyPairSync('ed25519');
  return { ...publicKey.export({ format: 'jwk' }), kid };
}

/** @param {string} kid @param {number} [bits] */
function rsaPublic(kid, bits = 2048) {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: bits });
  return { ...publicKey.export({ format: 'jwk' }), kid };
}

/**
 * The ClientError thrown by `fn`; fails the test if nothing is thrown.
 * @param {() => unknown} fn
 * @returns {ClientError}
 */
function refusal(fn) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ClientError);
    return /** @type {ClientError} */ (err);
  }
  throw new Error('expected jwks to be refused');
}

describe('validateJwks', () => {
  it('stores public members only, in a fixed order, and drops unknown members', () => {
    const ec = { ...ecPublic('k1'), x5c: ['MIIB'], ext: true, key_ops: ['verify'], use: 'sig' };
    const stored = validateJwks({ keys: [ec] });
    expect(stored.keys).toEqual([
      { kty: 'EC', crv: 'P-256', x: ec.x, y: ec.y, kid: 'k1', use: 'sig' },
    ]);
    expect(Object.keys(stored.keys[0])).toEqual(['kty', 'crv', 'x', 'y', 'kid', 'use']);
  });

  it('accepts Ed25519 (EdDSA or Ed25519 alg) and RSA 2048 (RS256 or PS256)', () => {
    const ed = edPublic('ed');
    const rsa = rsaPublic('rsa');
    expect(validateJwks({ keys: [{ ...ed, alg: 'EdDSA' }] }).keys[0]).toMatchObject({
      kty: 'OKP',
      crv: 'Ed25519',
      alg: 'EdDSA',
    });
    expect(validateJwks({ keys: [{ ...ed, alg: 'Ed25519' }] }).keys[0].alg).toBe('Ed25519');
    expect(validateJwks({ keys: [{ ...rsa, alg: 'PS256' }] }).keys[0]).toMatchObject({
      kty: 'RSA',
      alg: 'PS256',
      kid: 'rsa',
    });
  });

  it('accepts one to four keys with distinct kids', () => {
    const keys = [ecPublic('a'), ecPublic('b'), ecPublic('c'), ecPublic('d')];
    expect(validateJwks({ keys }).keys.map((k) => k.kid)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('refuses an empty set, more than four keys, and anything but a keys object', () => {
    expect(refusal(() => validateJwks({ keys: [] })).details?.[0].path).toBe('/jwks/keys');
    const five = [1, 2, 3, 4, 5].map((i) => ecPublic(`k${i}`));
    expect(refusal(() => validateJwks({ keys: five })).message).toMatch(/1 to 4/);
    expect(refusal(() => validateJwks({})).message).toMatch(/keys/);
    expect(refusal(() => validateJwks({ keys: 'x' })).message).toMatch(/1 to 4/);
    expect(refusal(() => validateJwks([ecPublic('a')])).message).toMatch(/object/);
    expect(refusal(() => validateJwks({ keys: [ecPublic('a')], extra: 1 })).details).toEqual([
      { path: '/jwks/extra', message: 'jwks may only contain keys' },
    ]);
  });

  it('refuses a key that is not a JWK object or has an unsupported type', () => {
    expect(refusal(() => validateJwks({ keys: ['x'] })).details?.[0].path).toBe('/jwks/keys/0');
    const symmetric = { kty: 'oct', kid: 's' };
    expect(refusal(() => validateJwks({ keys: [symmetric] })).details?.[0].path).toBe(
      '/jwks/keys/0/kty',
    );
    const wrongCurve = { ...ecPublic('p384'), crv: 'P-384' };
    expect(refusal(() => validateJwks({ keys: [wrongCurve] })).message).toMatch(/EC P-256/);
  });

  it('refuses an RSA key below 2048 bits', () => {
    const e = refusal(() => validateJwks({ keys: [rsaPublic('small', 1024)] }));
    expect(e.message).toBe('RSA keys must be at least 2048 bits');
  });

  it('refuses a key whose coordinates do not form a valid public key', () => {
    const bad = { ...ecPublic('bad'), x: 'AAAA' };
    expect(refusal(() => validateJwks({ keys: [bad] })).message).toBe(
      'key is not a valid public key',
    );
  });

  it('refuses a missing, empty, long, spaced or duplicate kid', () => {
    const base = ecPublic('x');
    const noKid = Object.fromEntries(Object.entries(base).filter(([k]) => k !== 'kid'));
    expect(refusal(() => validateJwks({ keys: [noKid] })).details?.[0].path).toBe(
      '/jwks/keys/0/kid',
    );
    expect(refusal(() => validateJwks({ keys: [{ ...base, kid: '' }] })).message).toMatch(/kid/);
    expect(refusal(() => validateJwks({ keys: [{ ...base, kid: 'a b' }] })).message).toMatch(/kid/);
    expect(refusal(() => validateJwks({ keys: [{ ...base, kid: 'a\tb' }] })).message).toMatch(
      /kid/,
    );
    expect(
      refusal(() => validateJwks({ keys: [{ ...base, kid: 'k'.repeat(101) }] })).message,
    ).toMatch(/kid/);
    expect(validateJwks({ keys: [{ ...base, kid: 'k'.repeat(100) }] }).keys[0].kid).toHaveLength(
      100,
    );
    const dup = refusal(() => validateJwks({ keys: [ecPublic('same'), ecPublic('same')] }));
    expect(dup.message).toBe('kid must be unique within jwks');
    expect(dup.details?.[0].path).toBe('/jwks/keys/1/kid');
  });

  it('refuses use other than sig, an alg that does not fit the key, and key_ops other than verify', () => {
    const ec = ecPublic('e');
    expect(refusal(() => validateJwks({ keys: [{ ...ec, use: 'enc' }] })).message).toMatch(/sig/);
    expect(refusal(() => validateJwks({ keys: [{ ...ec, alg: 'RS256' }] })).message).toMatch(
      /ES256/,
    );
    expect(
      refusal(() => validateJwks({ keys: [{ ...rsaPublic('r'), alg: 'ES256' }] })).message,
    ).toMatch(/RS256 or PS256/);
    expect(refusal(() => validateJwks({ keys: [{ ...ec, key_ops: ['sign'] }] })).message).toMatch(
      /verify/,
    );
    expect(validateJwks({ keys: [{ ...ec, key_ops: ['verify'] }] }).keys).toHaveLength(1);
  });

  it('refuses any key with a private or symmetric member, without echoing the value', () => {
    const priv = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
      format: 'jwk',
    });
    const e = refusal(() => validateJwks({ keys: [{ ...priv, kid: 'p' }] }));
    expect(e.message).toBe('jwks must contain public keys only');
    expect(JSON.stringify(e)).not.toContain(priv.d);

    for (const member of ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']) {
      const secret = `SECRET-VALUE-${member}-0123456789`;
      const key = { ...ecPublic(`m-${member}`), [member]: secret };
      const err = refusal(() => validateJwks({ keys: [key] }));
      expect(err.message).toBe('jwks must contain public keys only');
      expect(JSON.stringify(err)).not.toContain(secret);
    }
  });

  it('keeps key material out of a refusal for a malformed key too', () => {
    const err = refusal(() =>
      validateJwks({ keys: [{ kty: 'EC', crv: 'P-256', x: 'LEAK-X', y: 'LEAK-Y', kid: 'z' }] }),
    );
    expect(JSON.stringify(err)).not.toContain('LEAK-X');
  });
});

describe('validateMetadata and jwks', () => {
  it('accepts jwks only as an object, and null only when clearing on PATCH', () => {
    const jwks = { keys: [ecPublic('m')] };
    expect(validateMetadata({ jwks }).jwks.keys).toHaveLength(1);
    expect(() => validateMetadata({ jwks: null })).toThrowError(ClientError);
    expect(validateMetadata({ jwks: null }, { allowNullClear: true })).toEqual({ jwks: null });
  });

  it('accepts the auth method private_key_jwt', () => {
    expect(validateMetadata({ token_endpoint_auth_method: 'private_key_jwt' })).toEqual({
      token_endpoint_auth_method: 'private_key_jwt',
    });
  });

  it('keeps jwks_uri refused as an unknown property', () => {
    expect(() => validateMetadata({ jwks_uri: 'https://app.example.org/jwks.json' })).toThrowError(
      /Unknown property: jwks_uri/,
    );
  });
});

describe('serviceClientRuleDetails for key pairs', () => {
  const service = {
    grant_types: ['client_credentials'],
    scope: 'stt:use',
    allowed_resources: ['https://relay.example.org/api/v1/stt'],
  };
  const keys = { keys: [ecPublic('r')] };

  it('accepts a service client with private_key_jwt and jwks', () => {
    expect(
      serviceClientRuleDetails({
        ...service,
        token_endpoint_auth_method: 'private_key_jwt',
        jwks: keys,
      }),
    ).toEqual([]);
  });

  it('requires jwks for private_key_jwt, and refuses jwks with any other method', () => {
    const missing = serviceClientRuleDetails({
      ...service,
      token_endpoint_auth_method: 'private_key_jwt',
    });
    expect(missing.map((d) => d.path)).toContain('/jwks');
    for (const method of [undefined, 'client_secret_basic', 'client_secret_post', 'none']) {
      const details = serviceClientRuleDetails({
        ...service,
        ...(method ? { token_endpoint_auth_method: method } : {}),
        jwks: keys,
      });
      expect(details.map((d) => d.path)).toContain('/jwks');
    }
  });

  it('refuses private_key_jwt for a client that is not client_credentials only', () => {
    const signIn = serviceClientRuleDetails({
      grant_types: ['authorization_code'],
      token_endpoint_auth_method: 'private_key_jwt',
      jwks: keys,
    });
    expect(signIn.map((d) => d.path)).toContain('/token_endpoint_auth_method');
    const mixed = serviceClientRuleDetails({
      ...service,
      grant_types: ['client_credentials', 'authorization_code'],
      token_endpoint_auth_method: 'private_key_jwt',
      jwks: keys,
    });
    expect(mixed.map((d) => d.path)).toContain('/token_endpoint_auth_method');
  });

  it('refuses a client_secret on a private_key_jwt client', () => {
    const details = serviceClientRuleDetails({
      ...service,
      token_endpoint_auth_method: 'private_key_jwt',
      jwks: keys,
      client_secret: 'some-secret-that-must-not-be-here-0123456789',
    });
    expect(details.map((d) => d.path)).toContain('/client_secret');
  });

  it('still refuses client_credentials with method none, naming private_key_jwt as allowed', () => {
    const details = serviceClientRuleDetails({ ...service, token_endpoint_auth_method: 'none' });
    expect(details[0].message).toContain('private_key_jwt');
  });
});

describe('createServiceTokenSource with a private key', () => {
  it('needs exactly one of clientSecret or privateKey', () => {
    expect(() =>
      createServiceTokenSource({ tunnusUrl: 'https://id.example.org', clientId: 'x' }),
    ).toThrow(/exactly one/);
    expect(() =>
      createServiceTokenSource({
        tunnusUrl: 'https://id.example.org',
        clientId: 'x',
        clientSecret: 'a'.repeat(32),
        privateKey: {},
      }),
    ).toThrow(/exactly one/);
  });

  it('validates the private JWK at construction without echoing it', async () => {
    const { privateKey } = await generateServiceKeyPair({ kid: 'v1' });
    const base = { tunnusUrl: 'https://id.example.org', clientId: 'x' };
    const noD = Object.fromEntries(Object.entries(privateKey).filter(([k]) => k !== 'd'));
    expect(() => createServiceTokenSource({ ...base, privateKey: noD })).toThrow(/private JWK/);
    const noKid = Object.fromEntries(Object.entries(privateKey).filter(([k]) => k !== 'kid'));
    expect(() => createServiceTokenSource({ ...base, privateKey: noKid })).toThrow(/kid/);
    expect(() => createServiceTokenSource({ ...base, privateKey: 'SECRET-NOT-JSON{' })).toThrow(
      /private JWK/,
    );
    try {
      createServiceTokenSource({ ...base, privateKey: 'SECRET-NOT-JSON{' });
    } catch (err) {
      expect(String(err)).not.toContain('SECRET-NOT-JSON');
    }
    const rsa = {
      ...generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' }),
      kid: 'r',
    };
    expect(() => createServiceTokenSource({ ...base, privateKey: rsa })).toThrow(/private JWK/);
    expect(
      createServiceTokenSource({ ...base, privateKey: JSON.stringify(privateKey) }),
    ).toHaveProperty('getToken');
  });

  it('signs a fresh RFC 7523 assertion per request with no Authorization header', async () => {
    const { privateKey, publicJwks } = await generateServiceKeyPair({ kid: 'signer' });
    /** @type {{ url: string, headers: Record<string, string>, body: URLSearchParams }[]} */
    const sent = [];
    const fetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
      sent.push({ url, headers: init.headers, body: init.body });
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: `tok-${sent.length}`, expires_in: 600 }),
      };
    };
    let t = 1_700_000_000_000;
    const source = createServiceTokenSource({
      tunnusUrl: 'https://id.example.org/identity/',
      clientId: 'svc',
      privateKey,
      fetch: /** @type {any} */ (fetch),
      now: () => t,
      refreshMarginSeconds: 0,
    });
    await source.getToken({ resource: 'https://relay.example.org/stt', scope: 'stt:use' });
    t += 1000;
    source.clear();
    await source.getToken({ resource: 'https://relay.example.org/stt', scope: 'stt:use' });

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toBe('https://id.example.org/identity/token');
    expect(sent[0].headers).not.toHaveProperty('authorization');
    expect(sent[0].body.get('client_assertion_type')).toBe(
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    );
    expect(sent[0].body.get('grant_type')).toBe('client_credentials');

    const assertion = /** @type {string} */ (sent[0].body.get('client_assertion'));
    const [h, p, s] = assertion.split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    expect(header).toEqual({ alg: 'ES256', kid: 'signer', typ: 'JWT' });
    expect(claims).toMatchObject({
      iss: 'svc',
      sub: 'svc',
      aud: 'https://id.example.org/identity',
      iat: 1_700_000_000,
      exp: 1_700_000_060,
    });
    expect(typeof claims.jti).toBe('string');
    const publicKey = createPublicKey({ key: publicJwks.keys[0], format: 'jwk' });
    expect(
      verify(
        'sha256',
        Buffer.from(`${h}.${p}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(s, 'base64url'),
      ),
    ).toBe(true);

    const secondClaims = JSON.parse(
      Buffer.from(
        /** @type {string} */ (sent[1].body.get('client_assertion')).split('.')[1],
        'base64url',
      ).toString('utf8'),
    );
    expect(secondClaims.jti).not.toBe(claims.jti);
  });

  it('signs Ed25519 assertions with EdDSA', async () => {
    const { privateKey: priv, publicKey: pub } = generateKeyPairSync('ed25519');
    const privateKey = { ...priv.export({ format: 'jwk' }), kid: 'ed1' };
    /** @type {URLSearchParams | undefined} */
    let body;
    const source = createServiceTokenSource({
      tunnusUrl: 'https://id.example.org',
      clientId: 'edsvc',
      privateKey,
      fetch: /** @type {any} */ (
        async (/** @type {string} */ _u, /** @type {any} */ init) => {
          body = init.body;
          return { ok: true, status: 200, json: async () => ({ access_token: 'x' }) };
        }
      ),
    });
    await source.getToken({ resource: 'https://relay.example.org/stt' });
    const [h, p, s] = String(body?.get('client_assertion')).split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString('utf8'))).toMatchObject({
      alg: 'EdDSA',
      kid: 'ed1',
    });
    expect(verify(null, Buffer.from(`${h}.${p}`), pub, Buffer.from(s, 'base64url'))).toBe(true);
  });
});

describe('generateServiceKeyPair', () => {
  it('makes an ES256 pair whose kid is the RFC 7638 thumbprint by default', async () => {
    const { privateKey, publicJwks } = await generateServiceKeyPair();
    const { d, ...pub } = privateKey;
    expect(typeof d).toBe('string');
    const canonical = JSON.stringify({ crv: pub.crv, kty: pub.kty, x: pub.x, y: pub.y });
    expect(privateKey.kid).toBe(createHash('sha256').update(canonical).digest('base64url'));
    expect(privateKey).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' });
    expect(publicJwks.keys).toEqual([
      {
        kty: 'EC',
        crv: 'P-256',
        x: pub.x,
        y: pub.y,
        kid: privateKey.kid,
        use: 'sig',
        alg: 'ES256',
      },
    ]);
  });

  it('publishes a public set that the server accepts, and honours a given kid', async () => {
    const { privateKey, publicJwks } = await generateServiceKeyPair({ kid: 'release-2026' });
    expect(privateKey.kid).toBe('release-2026');
    expect(JSON.stringify(publicJwks)).not.toContain(privateKey.d);
    expect(validateJwks(publicJwks).keys[0].kid).toBe('release-2026');
  });
});
