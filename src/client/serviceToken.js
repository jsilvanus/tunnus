/**
 * Service-to-service tokens (OAuth client credentials) for consumers of a Tunnus-discoverable
 * service. Zero dependencies, like the rest of this folder.
 *
 *   const entry = (await fetchDiscoveryCatalog({ tunnusUrl, type: 'stt' })).services[0];
 *   const tokens = createServiceTokenSource({ tunnusUrl, clientId, clientSecret });   // or { privateKey }
 *   const token = await tokens.getToken(entry);          // cached until shortly before it expires
 *   fetch(`${entry.endpoint_url}/jobs`, { headers: { Authorization: `Bearer ${token}` } });
 *
 * With a key pair (token_endpoint_auth_method private_key_jwt) the service signs a short JWT
 * assertion (RFC 7523) with its private JWK instead of sending a secret. Create a pair with
 * `generateServiceKeyPair()`; store `privateKey` in the app's environment and `publicJwks` as the
 * client's `jwks` (see docs/deployment.md, Service clients).
 */

const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
/** Lifetime of a client assertion this module signs (Tunnus accepts at most 5 minutes). */
const ASSERTION_TTL_SECONDS = 60;

/**
 * Signing parameters per supported private JWK type.
 * @type {Record<string, { crv: string, alg: string, importParams: any, signParams: any }>}
 */
const KEY_TYPES = {
  EC: {
    crv: 'P-256',
    alg: 'ES256',
    importParams: { name: 'ECDSA', namedCurve: 'P-256' },
    signParams: { name: 'ECDSA', hash: 'SHA-256' },
  },
  OKP: {
    crv: 'Ed25519',
    alg: 'EdDSA',
    importParams: { name: 'Ed25519' },
    signParams: { name: 'Ed25519' },
  },
};

/**
 * WebCrypto (the global in Node 20+ and browsers). Typed loosely: JWK import and the ECDSA/Ed25519
 * parameter objects are checked by WebCrypto itself at run time.
 * @returns {any}
 */
const subtle = () => globalThis.crypto.subtle;

/**
 * Check a private JWK's shape (no key material in the messages). Returns it as a plain object.
 * @param {unknown} input A JWK object, or a JSON string of one.
 * @returns {Record<string, any>}
 */
function parsePrivateJwk(input) {
  const refuse = () => {
    throw new Error('privateKey must be a private JWK (EC P-256 or OKP Ed25519) with a kid');
  };
  /** @type {unknown} */
  let jwk = input;
  if (typeof input === 'string') {
    try {
      jwk = JSON.parse(input);
    } catch {
      refuse();
    }
  }
  if (typeof jwk !== 'object' || jwk === null || Array.isArray(jwk)) refuse();
  const j = /** @type {Record<string, any>} */ (jwk);
  if (typeof j.d !== 'string' || j.d.length === 0) refuse();
  if (typeof j.kid !== 'string' || j.kid.length === 0) refuse();
  if (!Object.hasOwn(KEY_TYPES, String(j.kty)) || j.crv !== KEY_TYPES[j.kty].crv) refuse();
  return j;
}

/**
 * Import the signing key once (WebCrypto keeps it non-extractable).
 * @param {Record<string, any>} jwk
 * @returns {Promise<CryptoKey>}
 */
function importSigningKey(jwk) {
  const type = KEY_TYPES[jwk.kty];
  const members = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d };
  return subtle().importKey('jwk', members, type.importParams, false, ['sign']);
}

/**
 * RFC 7638 thumbprint of a public JWK (the default kid).
 * @param {{ crv: string, kty: string, x: string, y: string }} publicJwk
 * @returns {Promise<string>}
 */
async function jwkThumbprint({ crv, kty, x, y }) {
  const canonical = JSON.stringify({ crv, kty, x, y });
  const digest = await subtle().digest('SHA-256', new TextEncoder().encode(canonical));
  return Buffer.from(digest).toString('base64url');
}

/**
 * Create an ES256 key pair for a service client. Keep `privateKey` in the app's environment (a
 * secret) and give `publicJwks` to Tunnus as the client's `jwks`.
 * @param {{ kid?: string }} [options] kid defaults to the RFC 7638 thumbprint of the public key
 * @returns {Promise<{ privateKey: Record<string, string>, publicJwks: { keys: Record<string, string>[] } }>}
 */
export async function generateServiceKeyPair({ kid } = {}) {
  const pair = await subtle().generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const pub = /** @type {Record<string, string>} */ (
    await subtle().exportKey('jwk', pair.publicKey)
  );
  const priv = /** @type {Record<string, string>} */ (
    await subtle().exportKey('jwk', pair.privateKey)
  );
  const members = { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y };
  const keyId = kid ?? (await jwkThumbprint(members));
  return {
    privateKey: { ...members, d: priv.d, kid: keyId, use: 'sig', alg: 'ES256' },
    publicJwks: { keys: [{ ...members, kid: keyId, use: 'sig', alg: 'ES256' }] },
  };
}

/**
 * @typedef {object} ServiceTokenOptions
 * @property {string} tunnusUrl Issuer URL of Tunnus (the part before `/token`), e.g. `https://id.example.org/identity`
 * @property {string} clientId
 * @property {string} [clientSecret] Secret-based client (exactly one of clientSecret or privateKey)
 * @property {object | string} [privateKey] Private JWK (object or JSON string) of a private_key_jwt client
 * @property {typeof globalThis.fetch} [fetch]
 * @property {() => number} [now] Milliseconds, for tests
 * @property {number} [refreshMarginSeconds] Renew this long before expiry (default 60)
 */

/**
 * What a discovery entry says about authentication, in the shape the relay registers:
 * `{ type: 'oidc', resource, scope, grant: 'client_credentials' }`.
 * @param {{ auth?: Record<string, any>, endpoint_url?: string }} entry
 * @returns {{ resource: string, scope: string }}
 */
export function authRequirementOf(entry) {
  const auth = entry?.auth ?? {};
  if (auth.type !== 'oidc')
    throw new Error(`service does not use OIDC tokens (auth.type=${auth.type})`);
  if (auth.grant && auth.grant !== 'client_credentials') {
    throw new Error(`unsupported grant "${auth.grant}"`);
  }
  if (typeof auth.resource !== 'string' || !auth.resource) {
    throw new Error('the catalog entry has no auth.resource');
  }
  return { resource: auth.resource, scope: typeof auth.scope === 'string' ? auth.scope : '' };
}

/**
 * Create a token source with an in-memory cache keyed by resource and scope. Concurrent callers
 * share one request.
 * @param {ServiceTokenOptions} options
 */
export function createServiceTokenSource(options) {
  const { tunnusUrl, clientId } = options;
  const hasSecret = options.clientSecret !== undefined && options.clientSecret !== null;
  const hasKey = options.privateKey !== undefined && options.privateKey !== null;
  if (hasSecret === hasKey) {
    throw new Error('createServiceTokenSource needs exactly one of clientSecret or privateKey');
  }
  const privateJwk = hasKey ? parsePrivateJwk(options.privateKey) : undefined;
  /** @type {Promise<CryptoKey> | undefined} */
  let signingKey;
  const doFetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const marginMs = (options.refreshMarginSeconds ?? 60) * 1000;
  const audience = String(tunnusUrl).replace(/\/+$/, '');
  const tokenUrl = `${audience}/token`;
  /** @type {Map<string, { token: string, expiresAt: number }>} */
  const cache = new Map();
  /** @type {Map<string, Promise<string>>} */
  const inflight = new Map();

  /**
   * @param {{ resource: string, scope: string }} req
   * @returns {Promise<string>}
   */
  async function request({ resource, scope }) {
    const body = new URLSearchParams({ grant_type: 'client_credentials', resource });
    if (scope) body.set('scope', scope);
    /** @type {Record<string, string>} */
    const headers = { 'content-type': 'application/x-www-form-urlencoded' };
    if (privateJwk) {
      body.set('client_assertion_type', JWT_BEARER);
      body.set('client_assertion', await clientAssertion());
    } else {
      headers.authorization = `Basic ${Buffer.from(
        `${encodeURIComponent(clientId)}:${encodeURIComponent(String(options.clientSecret))}`,
      ).toString('base64')}`;
    }
    const res = await doFetch(tokenUrl, { method: 'POST', headers, body });
    /** @type {any} */
    let json;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (!res.ok || typeof json?.access_token !== 'string') {
      // Never include the secret or the response body's token in the message.
      throw new Error(
        `token request failed: ${res.status} ${json?.error ?? 'error'}${
          json?.error_description ? ` (${json.error_description})` : ''
        }`,
      );
    }
    const ttl = Number(json.expires_in) > 0 ? Number(json.expires_in) : 300;
    cache.set(`${resource} ${scope}`, { token: json.access_token, expiresAt: now() + ttl * 1000 });
    return json.access_token;
  }

  /**
   * A fresh, single-use client assertion (RFC 7523) signed with the private key. Never contains the
   * key itself.
   * @returns {Promise<string>}
   */
  async function clientAssertion() {
    if (!privateJwk) throw new Error('no private key configured');
    signingKey ??= importSigningKey(privateJwk);
    const key = await signingKey;
    const type = KEY_TYPES[privateJwk.kty];
    const iat = Math.floor(now() / 1000);
    const header = { alg: type.alg, kid: privateJwk.kid, typ: 'JWT' };
    const claims = {
      iss: clientId,
      sub: clientId,
      aud: audience,
      jti: globalThis.crypto.randomUUID(),
      iat,
      exp: iat + ASSERTION_TTL_SECONDS,
    };
    const signingInput = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(
      JSON.stringify(claims),
    ).toString('base64url')}`;
    const signature = await subtle().sign(
      type.signParams,
      key,
      new TextEncoder().encode(signingInput),
    );
    return `${signingInput}.${Buffer.from(signature).toString('base64url')}`;
  }

  return {
    /**
     * A token for a catalog entry (uses `entry.auth.resource` and `entry.auth.scope`), or for an
     * explicit `{ resource, scope }`.
     * @param {{ auth?: Record<string, any> } | { resource: string, scope?: string }} target
     * @returns {Promise<string>}
     */
    async getToken(target) {
      const need =
        'resource' in target && typeof target.resource === 'string'
          ? { resource: target.resource, scope: target.scope ?? '' }
          : authRequirementOf(/** @type {any} */ (target));
      const key = `${need.resource} ${need.scope}`;
      const hit = cache.get(key);
      if (hit && hit.expiresAt - marginMs > now()) return hit.token;
      let pending = inflight.get(key);
      if (!pending) {
        pending = request(need).finally(() => inflight.delete(key));
        inflight.set(key, pending);
      }
      return pending;
    },
    /** Forget cached tokens (after a 401 from the service). */
    clear() {
      cache.clear();
    },
  };
}
