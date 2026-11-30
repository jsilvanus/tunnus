/**
 * Scopes that exist only for service clients using the client credentials grant.
 *
 * They are known to the provider (so a client's `scope` metadata can list them) but they are never
 * placed in a token issued to a person: `getResourceServerInfo` offers them to a resource server
 * only while the request is a `client_credentials` token request.
 */
export const SERVICE_SCOPES = Object.freeze(['stt:use', 'stt:read', 'stt:admin']);

/**
 * True when `scope` is a service scope.
 * @param {string} scope
 * @returns {boolean}
 */
export function isServiceScope(scope) {
  return SERVICE_SCOPES.includes(scope);
}

/**
 * Split a space-separated scope string into unique non-empty values.
 * @param {unknown} scope
 * @returns {string[]}
 */
export function splitScope(scope) {
  if (typeof scope !== 'string') return [];
  return [...new Set(scope.split(/\s+/).filter(Boolean))];
}

/**
 * The service scopes a client may use: the entries of its `scope` metadata that are service scopes.
 * @param {{ scope?: unknown } | undefined | null} client
 * @returns {string[]}
 */
export function serviceScopesOf(client) {
  return splitScope(client?.scope).filter(isServiceScope);
}

/**
 * True when a client may only use the client credentials grant.
 * @param {{ grant_types?: unknown } | undefined | null} client
 * @returns {boolean}
 */
export function isServiceOnlyClient(client) {
  const types = client?.grant_types;
  return Array.isArray(types) && types.length > 0 && types.every((t) => t === 'client_credentials');
}
