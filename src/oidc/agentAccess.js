/**
 * Which clients accept agent accounts (docs/agent-accounts-plan.md, "Which clients accept agents").
 *
 * A registered client (operator-made, `client_id` not a URL) accepts agents when its metadata
 * says `allow_agents: true`. A client identified by a metadata document (`client_id` is an
 * http(s) URL) describes itself, so its word does not count: it accepts agents only for resources
 * listed in `AGENT_RESOURCE_URLS`, and only when every requested resource is listed.
 *
 * Everything here is fail-closed: with the feature off, with no client, or with no resource on a
 * metadata-document client, the answer is false.
 */

/**
 * True when the value parses as an http(s) URL. A registered client id never does
 * (CLIENT_ID_PATTERN), so this tells a metadata-document client from a registered one.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Resource indicators compare without a trailing slash, the same way config.agents.resourceUrls
 * is stored.
 * @param {string} value
 * @returns {string}
 */
function normaliseResource(value) {
  return value.replace(/\/+$/, '');
}

/**
 * Every resource indicator a request or a stored grant names: the `resource` request parameter
 * (a string or an array) and the resource stored on the token or code being used (`resource`,
 * or `aud` for an access token). oidc-provider may use either one, so both count.
 * @param {{ params?: Record<string, unknown>, sources?: (Record<string, any> | undefined)[] }} input
 * @returns {string[]} unique, normalised, non-empty
 */
export function requestedResources({ params, sources = [] }) {
  /** @type {unknown[]} */
  const raw = [];
  const add = (/** @type {unknown} */ v) => {
    if (Array.isArray(v)) raw.push(...v);
    else if (v !== undefined && v !== null) raw.push(v);
  };
  add(params?.resource);
  for (const source of sources) {
    if (!source) continue;
    add(source.resource);
    add(source.aud);
  }
  const out = new Set();
  for (const value of raw) {
    if (typeof value === 'string' && value.length > 0) out.add(normaliseResource(value));
  }
  return [...out];
}

/**
 * Whether a client may sign in or keep a token for an agent account.
 * @param {{
 *   client: any,
 *   resources?: string[],
 *   agents: { enabled?: boolean, resourceUrls?: string[], blockedResourceUrls?: string[] },
 * }} input `client` is the oidc-provider client (or a metadata-like object with clientId or
 *   client_id and allow_agents); `resources` comes from requestedResources.
 * @returns {boolean}
 */
export function clientAcceptsAgents({ client, resources = [], agents }) {
  if (!agents?.enabled || !client) return false;
  // A blocked resource refuses agents for every client, and wins over AGENT_RESOURCE_URLS.
  const blocked = new Set((agents.blockedResourceUrls ?? []).map(normaliseResource));
  if (resources.some((r) => blocked.has(normaliseResource(r)))) return false;
  const clientId = client.clientId ?? client.client_id;
  if (!isHttpUrl(clientId)) return client.allow_agents === true;
  // Metadata document: `allow_agents` is refused from a document (see OPERATOR_CLIENT_METADATA_PROPERTIES),
  // so only the configured resources decide.
  if (resources.length === 0) return false;
  const allowed = new Set((agents.resourceUrls ?? []).map(normaliseResource));
  return resources.every((r) => allowed.has(normaliseResource(r)));
}
