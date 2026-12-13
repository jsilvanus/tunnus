/**
 * CORS for the public discovery catalog, so browser apps on other origins
 * (for example a Canva app) can read it.
 *
 * Only discovery paths are affected, and only for origins on the exact allow-list.
 * Other origins get no CORS headers, and other paths are untouched.
 */

const DISCOVERY_PATHS = ['/api/v1/discovery', '/discovery'];
const ALLOWED_METHODS = 'GET, OPTIONS';
const ALLOWED_HEADERS = 'Authorization, Accept';
const PREFLIGHT_MAX_AGE_SECONDS = 600;

/**
 * @param {string} path
 * @returns {boolean}
 */
function isDiscoveryPath(path) {
  return DISCOVERY_PATHS.some((base) => path === base || path.startsWith(`${base}/`));
}

/**
 * @param {{ allowedOrigins?: string[] }} options
 *   Exact origins such as `https://app-abc.canva-apps.com`. No wildcards.
 * @returns {import('express').RequestHandler}
 */
export function createDiscoveryCors({ allowedOrigins = [] } = {}) {
  const allowed = new Set(allowedOrigins);

  return (req, res, next) => {
    if (allowed.size === 0 || !isDiscoveryPath(req.path)) {
      return next();
    }
    const origin = req.get('Origin');
    if (!origin || !allowed.has(origin)) {
      return next();
    }

    res.vary('Origin');
    res.set('Access-Control-Allow-Origin', origin);

    if (req.method === 'OPTIONS') {
      res.set({
        'Access-Control-Allow-Methods': ALLOWED_METHODS,
        'Access-Control-Allow-Headers': ALLOWED_HEADERS,
        'Access-Control-Max-Age': String(PREFLIGHT_MAX_AGE_SECONDS),
      });
      return res.status(204).end();
    }
    return next();
  };
}
