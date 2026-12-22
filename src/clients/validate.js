import { createPublicKey, randomBytes } from 'node:crypto';
import Provider, { errors as oidcErrors } from 'oidc-provider';
import { generateKey } from '../oidc/keys.js';
import {
  isServiceOnlyClient,
  isServiceScope,
  serviceScopeList,
  splitScope,
} from '../oidc/serviceScopes.js';

export const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export const ALLOWED_METADATA_KEYS = new Set([
  'redirect_uris',
  'post_logout_redirect_uris',
  'token_endpoint_auth_method',
  'grant_types',
  'response_types',
  'first_party',
  'always_include_groups',
  'allow_anonymous',
  'allow_agents',
  'allowed_resources',
  'scope',
  'backchannel_logout_uri',
  'backchannel_logout_session_required',
  'id_token_signed_response_alg',
  'client_name',
  'directory_groups',
  'jwks',
]);

/**
 * Client metadata keys only the operator may set. A client identified by a metadata document
 * (an https client_id) supplies its own metadata, so these are refused from it.
 */
export const OPERATOR_CLIENT_METADATA_PROPERTIES = Object.freeze([
  'first_party',
  'always_include_groups',
  'allow_anonymous',
  'allow_agents',
  'disabled',
  'allowed_resources',
  'directory_groups',
]);

/** Every extra metadata key oidc-provider stores on a client. */
export const EXTRA_CLIENT_METADATA_PROPERTIES = Object.freeze([
  ...OPERATOR_CLIENT_METADATA_PROPERTIES,
  'backchannel_logout_uri',
  'backchannel_logout_session_required',
]);

/**
 * Token endpoint auth methods the provider accepts for registered clients. client_secret_jwt is
 * never offered (Tunnus never allowed it), so oidc-provider drops it from its own defaults.
 */
export const PROVIDER_CLIENT_AUTH_METHODS = Object.freeze(
  /** @type {const} */ (['client_secret_basic', 'client_secret_post', 'private_key_jwt', 'none']),
);

export const ALLOWED_AUTH_METHODS = new Set(
  /** @type {readonly string[]} */ (PROVIDER_CLIENT_AUTH_METHODS),
);

/**
 * True when the auth method authenticates with a client_secret. `none` (public clients) and
 * `private_key_jwt` (key pairs) hold no secret.
 * @param {string} method
 * @returns {boolean}
 */
export function usesClientSecret(method) {
  return method !== 'none' && method !== 'private_key_jwt';
}

/** Public JWK members Tunnus stores (everything else in a key is dropped). */
const JWK_PUBLIC_MEMBERS = ['kty', 'crv', 'x', 'y', 'n', 'e', 'kid', 'use', 'alg'];
/** Private or symmetric key members: a jwks entry carrying any of these is refused outright. */
const JWK_PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];
/** Algorithms that may be named on a key, per key type. */
const JWK_ALGS_BY_KIND = /** @type {Record<string, readonly string[]>} */ (
  Object.freeze({
    EC: ['ES256'],
    Ed25519: ['EdDSA', 'Ed25519'],
    RSA: ['RS256', 'PS256'],
  })
);
export const JWKS_MAX_KEYS = 4;
const RSA_MIN_MODULUS_BITS = 2048;

const URL_ARRAY_KEYS = new Set(['redirect_uris', 'post_logout_redirect_uris']);
const STRING_ARRAY_KEYS = new Set(['grant_types', 'response_types']);
/** Group names as used for directory visibility: no '=' or ':' (Tunnus group rule). */
export const DIRECTORY_GROUP_RE = /^[A-Za-z0-9_\u00c0-\u017e][A-Za-z0-9_\u00c0-\u017e./@-]{0,127}$/;
const BOOLEAN_KEYS = new Set([
  'first_party',
  'always_include_groups',
  'allow_anonymous',
  'allow_agents',
  'backchannel_logout_session_required',
]);

/**
 * Error for client validation, conflict, or lookup failures.
 */
export class ClientError extends Error {
  /**
   * @param {'invalid_request' | 'not_found' | 'client_managed_by_file'} code
   * @param {string} message
   * @param {{ path: string, message: string }[]} [details]
   */
  constructor(code, message, details) {
    super(message);
    this.name = 'ClientError';
    this.code = code;
    this.details = details;
  }
}

/**
 * True for a non-null, non-array object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Absolute URL without whitespace; https required except http://localhost and http://127.0.0.1.
 * @param {unknown} value
 * @returns {value is string}
 */
export function isAllowedUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || /\s/.test(value)) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
  if (parsed.protocol === 'http:') {
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  }
  return false;
}

/**
 * Validate a client_id against CLIENT_ID_PATTERN.
 * @param {unknown} clientId
 * @returns {string}
 */
export function validateClientId(clientId) {
  if (typeof clientId !== 'string' || !CLIENT_ID_PATTERN.test(clientId)) {
    throw new ClientError('invalid_request', 'Invalid client_id', [
      { path: '/client_id', message: 'must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$' },
    ]);
  }
  return clientId;
}

/**
 * Generate a 32-byte random secret encoded as base64url.
 * @returns {string}
 */
export function generateClientSecret() {
  return randomBytes(32).toString('base64url');
}

/**
 * Validate a caller-supplied client secret: single-line string of at least 32 characters.
 * @param {unknown} secret
 * @returns {string}
 */
export function validateSuppliedSecret(secret) {
  if (typeof secret !== 'string' || /[\r\n]/.test(secret) || secret.length < 32) {
    throw new ClientError(
      'invalid_request',
      'client_secret must be a single line of at least 32 characters',
      [{ path: '/client_secret', message: 'must be a single line of at least 32 characters' }],
    );
  }
  return secret;
}

/**
 * Validate a `jwks` value (a set of public keys for a private_key_jwt client) and return the
 * stored form: `{ keys: [...] }` with public members only. Error text never includes key values.
 * @param {unknown} value
 * @returns {{ keys: Record<string, any>[] }}
 */
export function validateJwks(value) {
  /** @param {string} path @param {string} message @returns {ClientError} */
  const fail = (path, message) => new ClientError('invalid_request', message, [{ path, message }]);
  if (!isPlainObject(value)) throw fail('/jwks', 'jwks must be an object with a keys array');
  const extra = Object.keys(value).find((k) => k !== 'keys');
  if (extra !== undefined) throw fail(`/jwks/${extra}`, 'jwks may only contain keys');
  const keys = value.keys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > JWKS_MAX_KEYS) {
    throw fail('/jwks/keys', `jwks.keys must hold 1 to ${JWKS_MAX_KEYS} public keys`);
  }
  /** @type {Set<string>} */
  const kids = new Set();
  const stored = keys.map((/** @type {unknown} */ key, /** @type {number} */ i) => {
    const at = `/jwks/keys/${i}`;
    if (!isPlainObject(key)) throw fail(at, 'each key must be a JWK object');
    if (Object.keys(key).some((m) => JWK_PRIVATE_MEMBERS.includes(m))) {
      throw fail(at, 'jwks must contain public keys only');
    }
    /** @type {'EC' | 'Ed25519' | 'RSA' | null} */
    const kind =
      key.kty === 'EC' && key.crv === 'P-256'
        ? 'EC'
        : key.kty === 'OKP' && key.crv === 'Ed25519'
          ? 'Ed25519'
          : key.kty === 'RSA'
            ? 'RSA'
            : null;
    if (kind === null) throw fail(`${at}/kty`, 'key must be EC P-256, OKP Ed25519 or RSA');
    /** @type {import('node:crypto').KeyObject} */
    let keyObject;
    try {
      const material = Object.fromEntries(
        ['kty', 'crv', 'x', 'y', 'n', 'e']
          .filter((m) => key[m] !== undefined)
          .map((m) => [m, key[m]]),
      );
      keyObject = createPublicKey({ key: material, format: 'jwk' });
    } catch {
      throw fail(at, 'key is not a valid public key');
    }
    if (
      kind === 'RSA' &&
      (keyObject.asymmetricKeyDetails?.modulusLength ?? 0) < RSA_MIN_MODULUS_BITS
    ) {
      throw fail(at, `RSA keys must be at least ${RSA_MIN_MODULUS_BITS} bits`);
    }
    if (
      typeof key.kid !== 'string' ||
      key.kid.length === 0 ||
      key.kid.length > 100 ||
      /[\s\p{Cc}]/u.test(key.kid)
    ) {
      throw fail(
        `${at}/kid`,
        'kid must be a non-empty string of up to 100 characters without whitespace or control characters',
      );
    }
    if (kids.has(key.kid)) throw fail(`${at}/kid`, 'kid must be unique within jwks');
    kids.add(key.kid);
    if (key.use !== undefined && key.use !== 'sig')
      throw fail(`${at}/use`, 'use must be "sig" when present');
    const algs = JWK_ALGS_BY_KIND[kind];
    if (key.alg !== undefined && !algs.includes(/** @type {string} */ (key.alg))) {
      throw fail(`${at}/alg`, `alg must fit the key (${algs.join(' or ')})`);
    }
    if (
      key.key_ops !== undefined &&
      !(Array.isArray(key.key_ops) && key.key_ops.length === 1 && key.key_ops[0] === 'verify')
    ) {
      throw fail(`${at}/key_ops`, 'key_ops must be ["verify"] when present');
    }
    /** @type {Record<string, any>} */
    const publicKey = {};
    for (const m of JWK_PUBLIC_MEMBERS) {
      if (key[m] !== undefined) publicKey[m] = key[m];
    }
    return publicKey;
  });
  return { keys: stored };
}

/**
 * Validate client metadata against the allowlisted keys and Tunnus rules.
 * Rejects any unknown key (including `client_secret` inside metadata).
 * @param {unknown} metadata
 * @param {{ allowNullClear?: boolean }} [options]
 * @returns {Record<string, any>}
 */
export function validateMetadata(metadata, { allowNullClear = false } = {}) {
  if (!isPlainObject(metadata)) {
    throw new ClientError('invalid_request', 'Metadata must be a JSON object', [
      { path: '/', message: 'must be an object' },
    ]);
  }

  /** @type {{ path: string, message: string }[]} */
  const unknownDetails = [];
  for (const key of Object.keys(metadata)) {
    if (!ALLOWED_METADATA_KEYS.has(key)) {
      unknownDetails.push({ path: `/${key}`, message: 'unknown property' });
    }
  }
  if (unknownDetails.length > 0) {
    throw new ClientError(
      'invalid_request',
      `Unknown property: ${unknownDetails.map((d) => d.path.slice(1)).join(', ')}`,
      unknownDetails,
    );
  }

  /** @type {{ path: string, message: string }[]} */
  const details = [];
  /** @type {Record<string, any>} */
  const cleaned = {};

  for (const [key, value] of Object.entries(metadata)) {
    if (value === undefined) continue;

    if (URL_ARRAY_KEYS.has(key)) {
      if (!Array.isArray(value)) {
        details.push({ path: `/${key}`, message: 'must be an array of URLs' });
        continue;
      }
      if (key === 'redirect_uris' && value.length === 0) {
        details.push({ path: '/redirect_uris', message: 'must contain at least one URI' });
        continue;
      }
      const bad = [];
      for (let i = 0; i < value.length; i++) {
        if (!isAllowedUrl(value[i])) {
          bad.push({
            path: `/${key}/${i}`,
            message: 'must be an https URL (http allowed only for localhost or 127.0.0.1)',
          });
        }
      }
      if (bad.length > 0) {
        details.push(...bad);
      } else {
        cleaned[key] = [...value];
      }
      continue;
    }

    if (key === 'allowed_resources') {
      if (!Array.isArray(value)) {
        details.push({
          path: '/allowed_resources',
          message: 'must be an array of URLs or resource identifiers',
        });
        continue;
      }
      const bad = [];
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        const ok = isAllowedUrl(item) || (typeof item === 'string' && CLIENT_ID_PATTERN.test(item));
        if (!ok) {
          bad.push({
            path: `/allowed_resources/${i}`,
            message:
              'must be an https URL (http allowed only for localhost or 127.0.0.1) or a resource identifier',
          });
        }
      }
      if (bad.length > 0) {
        details.push(...bad);
      } else {
        cleaned[key] = [...value];
      }
      continue;
    }

    if (key === 'directory_groups') {
      // Groups whose members this client may see in the staff directory (see src/web/directory.js).
      if (!Array.isArray(value) || value.length > 100) {
        details.push({
          path: '/directory_groups',
          message: 'must be an array of up to 100 group names',
        });
        continue;
      }
      const bad = [];
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (typeof item !== 'string' || !DIRECTORY_GROUP_RE.test(item)) {
          bad.push({
            path: `/directory_groups/${i}`,
            message: 'must be a group name of up to 128 characters without "=" or ":"',
          });
        }
      }
      if (bad.length > 0) {
        details.push(...bad);
      } else {
        cleaned[key] = [...new Set(value)];
      }
      continue;
    }

    if (key === 'scope') {
      const scopes = typeof value === 'string' ? splitScope(value) : null;
      if (scopes === null || scopes.length === 0) {
        details.push({ path: '/scope', message: 'must be a space-separated list of scopes' });
      } else {
        cleaned[key] = scopes.join(' ');
      }
      continue;
    }

    if (key === 'backchannel_logout_uri') {
      if (value === null && allowNullClear) {
        cleaned[key] = null;
      } else if (!isAllowedUrl(value)) {
        details.push({
          path: '/backchannel_logout_uri',
          message: 'must be an https URL (http allowed only for localhost or 127.0.0.1)',
        });
      } else {
        cleaned[key] = value;
      }
      continue;
    }

    if (key === 'jwks') {
      if (value === null && allowNullClear) {
        cleaned[key] = null;
      } else {
        try {
          cleaned[key] = validateJwks(value);
        } catch (err) {
          if (!(err instanceof ClientError)) throw err;
          details.push(...(err.details ?? []));
        }
      }
      continue;
    }

    if (key === 'token_endpoint_auth_method') {
      if (typeof value !== 'string' || !ALLOWED_AUTH_METHODS.has(value)) {
        details.push({
          path: '/token_endpoint_auth_method',
          message: 'must be one of client_secret_basic, client_secret_post, private_key_jwt, none',
        });
      } else {
        cleaned[key] = value;
      }
      continue;
    }

    if (STRING_ARRAY_KEYS.has(key)) {
      if (
        !Array.isArray(value) ||
        value.some((item) => typeof item !== 'string' || item.length === 0)
      ) {
        details.push({ path: `/${key}`, message: 'must be an array of non-empty strings' });
      } else {
        cleaned[key] = [...value];
      }
      continue;
    }

    if (BOOLEAN_KEYS.has(key)) {
      if (typeof value !== 'boolean') {
        details.push({ path: `/${key}`, message: 'must be a boolean' });
      } else {
        cleaned[key] = value;
      }
      continue;
    }

    if (key === 'id_token_signed_response_alg') {
      if (typeof value !== 'string' || value.trim().length === 0) {
        details.push({
          path: '/id_token_signed_response_alg',
          message: 'must be a non-empty string',
        });
      } else {
        cleaned[key] = value;
      }
      continue;
    }

    if (key === 'client_name') {
      if (value === null && allowNullClear) {
        cleaned[key] = null;
      } else if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200) {
        details.push({
          path: '/client_name',
          message: 'must be a non-empty string up to 200 characters',
        });
      } else {
        cleaned[key] = value.trim();
      }
    }
  }

  if (details.length > 0) {
    throw new ClientError('invalid_request', details[0].message, details);
  }
  return cleaned;
}

/**
 * Rules for the client credentials grant. A client that may use it is a service client:
 * it holds a secret, it is limited to the service scopes it lists in `scope`, and it can only get
 * tokens for resources named in `allowed_resources`. It cannot mix the grant with sign-in grants
 * (least privilege: a leaked service secret never yields a person's token path).
 * @param {Record<string, any>} meta Cleaned metadata (a full record on create/put, merged on patch).
 * @returns {{ path: string, message: string }[]}
 */
export function serviceClientRuleDetails(meta) {
  /** @type {{ path: string, message: string }[]} */
  const details = [];
  const authMethod = meta.token_endpoint_auth_method ?? 'client_secret_basic';
  const hasJwks = meta.jwks !== undefined && meta.jwks !== null;
  if (authMethod === 'private_key_jwt') {
    if (!isServiceOnlyClient(meta)) {
      details.push({
        path: '/token_endpoint_auth_method',
        message:
          'private_key_jwt is only for service clients whose only grant is client_credentials',
      });
    }
    if (!hasJwks) {
      details.push({ path: '/jwks', message: 'private_key_jwt needs jwks (the public keys)' });
    }
    if (meta.client_secret !== undefined && meta.client_secret !== null) {
      details.push({
        path: '/client_secret',
        message: 'a client with private_key_jwt has no client_secret',
      });
    }
  } else if (hasJwks) {
    details.push({
      path: '/jwks',
      message: 'jwks is only allowed with token_endpoint_auth_method private_key_jwt',
    });
  }
  const grants = Array.isArray(meta.grant_types) ? meta.grant_types : [];
  if (!grants.includes('client_credentials')) {
    if (splitScope(meta.scope).some((sc) => isServiceScope(sc))) {
      details.push({
        path: '/scope',
        message: 'service scopes are only for clients with the client_credentials grant',
      });
    }
    return details;
  }
  if (!isServiceOnlyClient(meta)) {
    details.push({
      path: '/grant_types',
      message: 'client_credentials cannot be combined with other grant types',
    });
  }
  if (meta.allow_anonymous) {
    details.push({
      path: '/allow_anonymous',
      message: 'allow_anonymous is not supported for client_credentials service clients',
    });
  }
  if (meta.allow_agents) {
    details.push({
      path: '/allow_agents',
      message: 'allow_agents is not supported for client_credentials service clients',
    });
  }
  if (authMethod === 'none') {
    details.push({
      path: '/token_endpoint_auth_method',
      message:
        'client_credentials needs client_secret_basic, client_secret_post or private_key_jwt',
    });
  }
  const scopes = splitScope(meta.scope);
  if (scopes.length === 0) {
    details.push({ path: '/scope', message: 'a service client must list its scopes' });
  } else if (scopes.some((sc) => !isServiceScope(sc))) {
    details.push({
      path: '/scope',
      message: `a service client may only use registered service scopes (${serviceScopeList().join(', ')})`,
    });
  }
  if (scopes.includes('directory:read')) {
    if (!Array.isArray(meta.directory_groups) || meta.directory_groups.length === 0) {
      details.push({
        path: '/directory_groups',
        message: 'a client with directory:read must list the groups whose members it may see',
      });
    }
  }
  if (!Array.isArray(meta.allowed_resources) || meta.allowed_resources.length === 0) {
    details.push({
      path: '/allowed_resources',
      message: 'a service client must list the resources it may get tokens for',
    });
  }
  return details;
}

/**
 * Normalize a client definition into the shape expected by oidc-provider.
 * Strips null/undefined fields so optional cleared properties do not fail oidc-provider's schema.
 * @param {Record<string, any>} client
 * @returns {import('oidc-provider').ClientMetadata}
 */
export function normalizeClientForProvider(client) {
  const {
    client_id,
    always_include_groups,
    allow_anonymous,
    allow_agents,
    first_party,
    disabled,
    ...rest
  } = client;
  /** @type {Record<string, any>} */
  const cleaned = {};
  for (const [k, v] of Object.entries(rest)) {
    if (v !== undefined && v !== null) cleaned[k] = v;
  }
  // A service client signs nobody in: no response types, and its token endpoint auth is a secret.
  const serviceOnly = isServiceOnlyClient(cleaned);
  return {
    id_token_signed_response_alg: 'RS256',
    ...(serviceOnly ? { response_types: [] } : {}),
    ...cleaned,
    client_id: String(client_id),
    always_include_groups: Boolean(always_include_groups),
    allow_anonymous: Boolean(allow_anonymous),
    allow_agents: Boolean(allow_agents),
    first_party: Boolean(first_party),
    disabled: Boolean(disabled),
  };
}

class DummyAdapter {
  constructor() {}
  async upsert() {}
  async find() {
    return undefined;
  }
  async findByUserCode() {
    return undefined;
  }
  async findByUid() {
    return undefined;
  }
  async destroy() {}
  async revokeByGrantId() {}
  async consume() {}
}

/** @type {Provider | undefined} */
let fallbackProvider;
/** Scope list the cached provider was built with (rebuilt when the service scopes change). */
let fallbackScopesKey = '';

/**
 * Cached fallback provider for validating client metadata when no live provider is passed.
 * @returns {Provider}
 */
function getFallbackProvider() {
  const scopesKey = serviceScopeList().join(' ');
  if (!fallbackProvider || fallbackScopesKey !== scopesKey) {
    fallbackScopesKey = scopesKey;
    const { priv } = generateKey();
    fallbackProvider = new Provider('https://tunnus.invalid', {
      adapter: DummyAdapter,
      jwks: { keys: [priv] },
      clientAuthMethods: [...PROVIDER_CLIENT_AUTH_METHODS],
      cookies: { keys: ['tunnus-client-validation-cookie-key'] },
      extraClientMetadata: { properties: EXTRA_CLIENT_METADATA_PROPERTIES },
      scopes: ['openid', 'offline_access', 'email', 'profile', 'groups', ...serviceScopeList()],
      features: {
        clientCredentials: { enabled: true },
        devInteractions: { enabled: false },
        backchannelLogout: { enabled: true },
        rpInitiatedLogout: { enabled: true },
      },
      pkce: { required: () => true },
    });
  }
  return fallbackProvider;
}

/**
 * Validate a candidate client object against oidc-provider's Client schema.
 * @param {Record<string, any>} clientObj
 * @param {Provider} [provider]
 */
export async function validateWithOidcProvider(clientObj, provider) {
  const ruleDetails = serviceClientRuleDetails(clientObj);
  if (ruleDetails.length > 0) {
    throw new ClientError('invalid_request', ruleDetails[0].message, ruleDetails);
  }
  const targetProvider = provider ?? getFallbackProvider();
  try {
    await targetProvider.Client.validate(
      /** @type {import('oidc-provider').ClientMetadata} */ (normalizeClientForProvider(clientObj)),
    );
  } catch (err) {
    if (err instanceof oidcErrors.InvalidClientMetadata) {
      const message = err.error_description || err.message || 'Invalid client metadata';
      const firstWord = message.split(/[\s:]/)[0];
      const path = ALLOWED_METADATA_KEYS.has(firstWord) ? `/${firstWord}` : '/';
      throw new ClientError('invalid_request', message, [{ path, message }]);
    }
    throw err;
  }
}
