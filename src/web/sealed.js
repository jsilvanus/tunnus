import { createHmac, timingSafeEqual } from 'node:crypto';
import { decryptWithKey, deriveSubkey, encryptWithKey } from '../oidc/keys.js';

/**
 * Cookie sealing and CSRF helpers shared by the account pages, the passkey routes and the
 * invitation pages (src/web/invite.js). Each use has its own purpose string, so a value sealed for
 * one purpose never opens as another.
 */

/** @param {string} header */
export function parseCookies(header) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

/**
 * @param {string} secret
 * @param {string} purpose
 * @param {unknown} value
 */
export function seal(secret, purpose, value) {
  return encryptWithKey(JSON.stringify(value), deriveSubkey(secret, purpose));
}

/**
 * @param {string} secret
 * @param {string} purpose
 * @param {string | undefined} raw
 */
export function unseal(secret, purpose, raw) {
  if (!raw) return null;
  try {
    const data = JSON.parse(decryptWithKey(raw, deriveSubkey(secret, purpose)));
    if (
      !data ||
      typeof data !== 'object' ||
      typeof data.exp !== 'number' ||
      data.exp <= Date.now()
    ) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

/**
 * @param {string} secret
 * @param {string} sid
 */
export function csrfToken(secret, sid) {
  return createHmac('sha256', deriveSubkey(secret, 'account-csrf')).update(sid).digest('hex');
}

/**
 * @param {string} secret
 * @param {string} sid
 * @param {unknown} sent
 */
export function validCsrf(secret, sid, sent) {
  if (typeof sent !== 'string') return false;
  const expected = csrfToken(secret, sid);
  return (
    sent.length === expected.length && timingSafeEqual(Buffer.from(sent), Buffer.from(expected))
  );
}
