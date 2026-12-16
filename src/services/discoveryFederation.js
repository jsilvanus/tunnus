import { logger as defaultLogger } from '../logger.js';

/** Request header carrying how many federation hops the request has already made. */
export const HOPS_HEADER = 'x-tunnus-discovery-hops';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Parse `DISCOVERY_UPSTREAMS`: a comma-separated list of base URLs of other Tunnus
 * instances whose discovery catalogs this instance merges into its own.
 * Throws on invalid entries so a misconfiguration fails at startup.
 *
 * @param {string[]} items
 * @returns {string[]} normalized base URLs (no trailing slash), de-duplicated
 */
export function parseDiscoveryUpstreams(items) {
  /** @type {string[]} */
  const out = [];
  for (const raw of items) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(`DISCOVERY_UPSTREAMS entry is not a URL: ${raw}`);
    }
    const local = LOCAL_HOSTS.has(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
      throw new Error(`DISCOVERY_UPSTREAMS entry must use https: ${raw}`);
    }
    if (url.search || url.hash || url.username || url.password) {
      throw new Error(`DISCOVERY_UPSTREAMS entry must be a bare base URL: ${raw}`);
    }
    const base = url.origin + url.pathname.replace(/\/+$/, '');
    if (!out.includes(base)) out.push(base);
  }
  return out;
}

/**
 * Read the federation hop count from an incoming request. Missing or invalid values count as 0.
 * @param {Record<string, string | string[] | undefined>} headers
 * @returns {number}
 */
export function readIncomingHops(headers) {
  const raw = headers[HOPS_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const n = Number.parseInt(value ?? '0', 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Keep only the public fields of a remote catalog entry and tag where it came from.
 * @param {any} item
 * @param {string} source
 */
function sanitizeRemoteService(item, source) {
  return {
    id: item.id,
    name: item.name,
    type: item.type,
    venue: item.venue,
    environment: typeof item.environment === 'string' ? item.environment : null,
    endpoint_url: item.endpoint_url ?? item.url,
    url: item.url ?? item.endpoint_url,
    ui_url: typeof item.ui_url === 'string' ? item.ui_url : null,
    mcp_url: typeof item.mcp_url === 'string' ? item.mcp_url : null,
    openapi_url: typeof item.openapi_url === 'string' ? item.openapi_url : null,
    endpoints:
      item.endpoints && typeof item.endpoints === 'object' && !Array.isArray(item.endpoints)
        ? item.endpoints
        : {},
    auth: item.auth && typeof item.auth === 'object' ? item.auth : { type: 'none' },
    capabilities: Array.isArray(item.capabilities) ? item.capabilities : [],
    metadata: item.metadata && typeof item.metadata === 'object' ? item.metadata : {},
    source,
  };
}

/**
 * @typedef {{ id: string, [key: string]: any }} CatalogService
 * @typedef {{ updated_at: string, services: CatalogService[] }} Catalog
 */

/**
 * Create a federation merger. It fetches `GET /api/v1/discovery` from each upstream Tunnus
 * instance, caches the result, and merges the upstream services into the local catalog.
 *
 * Rules:
 * - Local services always win over upstream services with the same id; the first upstream wins over later ones.
 * - Upstream services are tagged with `source` (the upstream base URL) and are never editable here.
 * - Chaining is bounded: each request carries a hop count, and no merging happens at `maxHops`.
 * - An instance never federates with its own origin.
 * - If an upstream is unreachable, its last good result is used; otherwise it contributes nothing.
 *
 * @param {{
 *   upstreams: string[],
 *   selfOrigin?: string,
 *   fetchImpl?: typeof fetch,
 *   cacheTtlMs?: number,
 *   timeoutMs?: number,
 *   maxHops?: number,
 *   now?: () => number,
 *   logger?: { warn: (obj: object, msg: string) => void },
 * }} options
 */
export function createDiscoveryFederation({
  upstreams,
  selfOrigin,
  fetchImpl = fetch,
  cacheTtlMs = 60_000,
  timeoutMs = 3000,
  maxHops = 3,
  now = () => Date.now(),
  logger = defaultLogger,
}) {
  const active = upstreams.filter((base) => !selfOrigin || new URL(base).origin !== selfOrigin);

  /** @type {Map<string, { services: CatalogService[], fetchedAt: number }>} */
  const cache = new Map();

  /**
   * @param {string} base
   * @param {number} incomingHops
   * @returns {Promise<CatalogService[]>}
   */
  async function fetchUpstream(base, incomingHops) {
    const cached = cache.get(base);
    if (cached && now() - cached.fetchedAt < cacheTtlMs) return cached.services;

    try {
      const res = await fetchImpl(`${base}/api/v1/discovery`, {
        headers: {
          accept: 'application/json',
          [HOPS_HEADER]: String(incomingHops + 1),
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`upstream responded ${res.status}`);
      const body = await res.json();
      if (!body || !Array.isArray(body.services)) throw new Error('upstream catalog malformed');

      /** @type {any[]} */
      const items = body.services;
      const services = items
        .filter((item) => item && typeof item.id === 'string')
        .map((item) => sanitizeRemoteService(item, base));
      cache.set(base, { services, fetchedAt: now() });
      return services;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn({ upstream: base, err: message }, 'discovery federation fetch failed');
      return cached ? cached.services : [];
    }
  }

  /**
   * Merge upstream services into a local catalog, applying the same filters the local query used.
   *
   * @param {Catalog} local
   * @param {{ incomingHops: number, type?: string, venue?: string, capability?: string, environment?: string }} query
   * @returns {Promise<Catalog>}
   */
  async function merge(local, { incomingHops, type, venue, capability, environment }) {
    if (active.length === 0 || incomingHops >= maxHops) return local;

    const perUpstream = await Promise.all(active.map((base) => fetchUpstream(base, incomingHops)));

    const seen = new Set(local.services.map((s) => s.id));
    const remote = [];
    for (const service of perUpstream.flat()) {
      if (seen.has(service.id)) continue;
      if (type && service.type !== type) continue;
      if (venue && service.venue !== venue) continue;
      if (environment && service.environment !== environment) continue;
      if (capability && !service.capabilities.includes(capability)) continue;
      seen.add(service.id);
      remote.push(service);
    }

    return { updated_at: local.updated_at, services: [...local.services, ...remote] };
  }

  return { merge, upstreams: active };
}
