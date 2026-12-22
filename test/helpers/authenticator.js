import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

/**
 * A software passkey authenticator for tests: ES256 keys, fmt 'none' attestation, node:crypto
 * only. `register` and `get` return the JSON a browser would send. Each takes overrides for one
 * negative test: origin, rpId, challenge, userVerified, crossOrigin, counter, userHandle (null
 * omits it), tampered (flips the signature), credentialId (register only).
 */

/**
 * @typedef {{
 *   origin?: string,
 *   rpId?: string,
 *   challenge?: string,
 *   userVerified?: boolean,
 *   crossOrigin?: boolean,
 *   counter?: number,
 *   userHandle?: string | null,
 *   tampered?: boolean,
 *   credentialId?: string,
 * }} Overrides
 */

/**
 * Minimal CBOR encoder: unsigned and negative ints, byte strings, text strings, arrays, maps
 * (a Map for integer keys, a plain object for text keys), booleans and null.
 * @param {unknown} v
 * @returns {Buffer}
 */
function cbor(v) {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') {
    const b = Buffer.from(v, 'utf8');
    return Buffer.concat([head(3, b.length), b]);
  }
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  if (v instanceof Map) {
    const parts = [head(5, v.size)];
    for (const [k, val] of v) parts.push(cbor(k), cbor(val));
    return Buffer.concat(parts);
  }
  if (typeof v === 'boolean') return Buffer.from([v ? 0xf5 : 0xf4]);
  if (v === null) return Buffer.from([0xf6]);
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (v));
  const parts = [head(5, entries.length)];
  for (const [k, val] of entries) parts.push(cbor(k), cbor(val));
  return Buffer.concat(parts);
}

/**
 * @param {number} major
 * @param {number} n
 * @returns {Buffer}
 */
function head(major, n) {
  const m = major << 5;
  if (n < 24) return Buffer.from([m | n]);
  if (n < 0x100) return Buffer.from([m | 24, n]);
  if (n < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = m | 25;
    b.writeUInt16BE(n, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = m | 26;
  b.writeUInt32BE(n, 1);
  return b;
}

/** @param {string | Buffer} s */
const sha256 = (s) => createHash('sha256').update(s).digest();

/**
 * @param {{ rpId: string, origin: string, counter?: number }} options
 */
export function createAuthenticator({ rpId, origin, counter = 0 }) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = /** @type {{ x: string, y: string }} */ (publicKey.export({ format: 'jwk' }));
  /** @type {[number, unknown][]} */
  const coseEntries = [
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, Buffer.from(jwk.x, 'base64url')],
    [-3, Buffer.from(jwk.y, 'base64url')],
  ];
  const cose = new Map(coseEntries);
  const credentialId = randomBytes(16).toString('base64url');
  /** @type {string | null} */
  let userHandle = null;
  let signs = counter;

  /**
   * @param {'webauthn.create' | 'webauthn.get'} type
   * @param {string} challenge
   * @param {Overrides} o
   */
  const clientData = (type, challenge, o) =>
    Buffer.from(
      JSON.stringify({
        type,
        challenge: o.challenge ?? challenge,
        origin: o.origin ?? origin,
        crossOrigin: o.crossOrigin ?? false,
      }),
      'utf8',
    );

  /**
   * @param {Overrides} o
   * @param {number} signCount
   * @param {Buffer | null} attested the attested credential data, registration only
   */
  const authData = (o, signCount, attested) => {
    const userVerified = o.userVerified ?? true;
    let flags = 0x01; // user present
    if (userVerified) flags |= 0x04; // user verified
    if (attested) flags |= 0x40; // attested credential data included
    const count = Buffer.alloc(4);
    count.writeUInt32BE(signCount >>> 0, 0);
    return Buffer.concat([
      sha256(o.rpId ?? rpId),
      Buffer.from([flags]),
      count,
      attested ?? Buffer.alloc(0),
    ]);
  };

  return {
    credentialId,

    /**
     * Create a passkey for the options' user.
     * @param {any} options PublicKeyCredentialCreationOptionsJSON
     * @param {Overrides} [o]
     */
    register(options, o = {}) {
      const id = o.credentialId ?? credentialId;
      const idBytes = Buffer.from(id, 'base64url');
      const aaguid = Buffer.alloc(16);
      const attested = Buffer.concat([
        aaguid,
        Buffer.from([idBytes.length >> 8, idBytes.length & 0xff]),
        idBytes,
        cbor(cose),
      ]);
      const attestationObject = cbor({
        fmt: 'none',
        attStmt: {},
        authData: authData(o, 0, attested),
      });
      userHandle = options.user.id;
      const cd = clientData('webauthn.create', options.challenge, o);
      return {
        id,
        rawId: id,
        type: 'public-key',
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
        response: {
          clientDataJSON: cd.toString('base64url'),
          attestationObject: attestationObject.toString('base64url'),
          transports: ['internal'],
        },
      };
    },

    /**
     * Sign in with the passkey.
     * @param {any} options PublicKeyCredentialRequestOptionsJSON
     * @param {Overrides} [o]
     */
    get(options, o = {}) {
      const signCount = o.counter ?? ++signs;
      const auth = authData(o, signCount, null);
      const cd = clientData('webauthn.get', options.challenge, o);
      const sig = sign('sha256', Buffer.concat([auth, sha256(cd)]), privateKey);
      if (o.tampered) sig[sig.length - 1] ^= 0xff;
      const handle = o.userHandle === undefined ? userHandle : o.userHandle;
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: cd.toString('base64url'),
          authenticatorData: auth.toString('base64url'),
          signature: sig.toString('base64url'),
          ...(handle === null || handle === undefined ? {} : { userHandle: handle }),
        },
      };
    },
  };
}
