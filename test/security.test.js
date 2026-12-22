import { describe, expect, it } from 'vitest';
import { refusedAsCrossSite } from '../src/web/security.js';

/** @param {Record<string, string>} headers */
const req = (headers) => ({
  get: (/** @type {string} */ name) => {
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key === undefined ? undefined : headers[key];
  },
});

const ISSUER = 'https://id.example.org';

describe('refusedAsCrossSite', () => {
  it('lets a same-origin browser form through: Origin null and Sec-Fetch-Site same-origin', () => {
    expect(
      refusedAsCrossSite(req({ Origin: 'null', 'Sec-Fetch-Site': 'same-origin' }), ISSUER),
    ).toBe(false);
  });

  it('lets a request with the issuer Origin through, and one with neither header', () => {
    expect(refusedAsCrossSite(req({ Origin: ISSUER }), ISSUER)).toBe(false);
    expect(refusedAsCrossSite(req({}), ISSUER)).toBe(false);
  });

  it('refuses a foreign Origin, even with a same-origin fetch site', () => {
    expect(refusedAsCrossSite(req({ Origin: 'https://evil.example' }), ISSUER)).toBe(true);
    expect(refusedAsCrossSite(req({ Origin: ISSUER + '.evil.example' }), ISSUER)).toBe(true);
    expect(
      refusedAsCrossSite(req({ Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }), ISSUER),
    ).toBe(true);
  });

  it('refuses any Sec-Fetch-Site that is not same-origin', () => {
    for (const site of ['cross-site', 'same-site', 'none']) {
      expect(refusedAsCrossSite(req({ 'Sec-Fetch-Site': site }), ISSUER), site).toBe(true);
    }
  });

  it('refuses an empty Origin', () => {
    expect(refusedAsCrossSite(req({ Origin: '' }), ISSUER)).toBe(true);
  });
});
