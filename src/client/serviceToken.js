/**
 * Service-to-service tokens (OAuth client credentials) for consumers of a Tunnus-discoverable
 * service. Zero dependencies, like the rest of this folder.
 *
 *   const entry = (await fetchDiscoveryCatalog({ tunnusUrl, type: 'stt' })).services[0];
 *   const tokens = createServiceTokenSource({ tunnusUrl, clientId, clientSecret });
 *   const token = await tokens.getToken(entry);          // cached until shortly before it expires
 *   fetch(`${entry.endpoint_url}/jobs`, { headers: { Authorization: `Bearer ${token}` } });
 */

/**
 * @typedef {object} ServiceTokenOptions
 * @property {string} tunnusUrl Issuer URL of Tunnus (the part before `/token`), e.g. `https://id.example.org/identity`
 * @property {string} clientId
 * @property {string} clientSecret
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
  const { tunnusUrl, clientId, clientSecret } = options;
  const doFetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const marginMs = (options.refreshMarginSeconds ?? 60) * 1000;
  const tokenUrl = `${String(tunnusUrl).replace(/\/+$/, '')}/token`;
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
    const res = await doFetch(tokenUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(
          `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
        ).toString('base64')}`,
      },
      body,
    });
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
