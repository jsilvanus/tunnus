/**
 * Security headers for every response: strict CSP without inline scripts,
 * HSTS (when the issuer is https), no framing, no sniffing.
 * @param {{ issuer: string }} config
 * @returns {import('express').RequestHandler}
 */
export function securityHeaders(config) {
  const https = config.issuer.startsWith('https:');
  return (_req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      ...(https ? { 'Strict-Transport-Security': 'max-age=63072000; includeSubDomains' } : {}),
    });
    next();
  };
}

/**
 * Cross-site check for a form POST. Refused when Sec-Fetch-Site is present and is not
 * `same-origin`, or when Origin is present, is not the string `null` (sent by browsers for a
 * same-origin POST under Referrer-Policy: no-referrer), and differs from the issuer's origin.
 * Missing both headers is allowed: the CSRF token decides then.
 * @param {{ get(name: string): string | undefined }} req
 * @param {string} issuerOrigin
 * @returns {boolean} true when the request must be refused
 */
export function refusedAsCrossSite(req, issuerOrigin) {
  const fetchSite = req.get('Sec-Fetch-Site');
  if (fetchSite !== undefined && fetchSite !== 'same-origin') return true;
  const origin = req.get('Origin');
  if (origin !== undefined && origin !== 'null' && origin !== issuerOrigin) return true;
  return false;
}
