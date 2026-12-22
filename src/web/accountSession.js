import { randomBytes } from 'node:crypto';
import { seal, unseal } from './sealed.js';

/**
 * The account session and the "fresh" proof cookies, written in one place. The passkey sign-in on
 * the account login page and the invitation join (src/web/invite.js) both sign a person in this
 * way. Both cookies are scoped to <base>/account, so /invite never receives them.
 */

/** The sealed account session (sid, userId, exp). */
export const COOKIE_SESSION = 'tunnus_account';
/** The sealed proof for passkey changes after an emailed code or a passkey (see markFresh). */
export const COOKIE_FRESH = 'tunnus_acct_fresh';
export const ACCOUNT_SESSION_MS = 60 * 60 * 1000;
/** How long a fresh proof lasts. */
export const FRESH_MS = 10 * 60 * 1000;

/**
 * Set a cookie for the account pages (path <base>/account).
 * @param {{ basePath: string, issuer: string }} config
 * @param {any} res
 * @param {string} name
 * @param {string} value
 * @param {number} maxAgeSec
 */
export function setAccountCookie(config, res, name, value, maxAgeSec) {
  res.cookie(name, value, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.issuer.startsWith('https:'),
    path: `${config.basePath}/account`,
    maxAge: maxAgeSec * 1000,
  });
}

/**
 * Clear a cookie of the account pages.
 * @param {{ basePath: string, issuer: string }} config
 * @param {any} res
 * @param {string} name
 */
export function clearAccountCookie(config, res, name) {
  res.clearCookie(name, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.issuer.startsWith('https:'),
    path: `${config.basePath}/account`,
  });
}

/**
 * Mark the browser fresh for ten minutes. Only the caller decides when this applies (an emailed
 * code, or a passkey); TOTP never does.
 * @param {{ keyEncryptionSecret: string, basePath: string, issuer: string }} config
 * @param {any} res
 * @param {string} userId
 */
export function markFresh(config, res, userId) {
  setAccountCookie(
    config,
    res,
    COOKIE_FRESH,
    seal(config.keyEncryptionSecret, 'account-fresh', { userId, exp: Date.now() + FRESH_MS }),
    FRESH_MS / 1000,
  );
}

/**
 * True when this browser carries a fresh proof for this very person. Another browser's proof, or
 * the shared last_email_verified_at, does not count.
 * @param {{ keyEncryptionSecret: string }} config
 * @param {Record<string, string>} cookies
 * @param {string} userId
 */
export function isFresh(config, cookies, userId) {
  const proof = unseal(config.keyEncryptionSecret, 'account-fresh', cookies[COOKIE_FRESH]);
  return Boolean(proof && proof.userId === userId);
}

/**
 * Sign a person in to /account: the session cookie, and the fresh proof, because the person has
 * just proved who they are (a passkey). Returns the session id.
 * @param {{ keyEncryptionSecret: string, basePath: string, issuer: string }} config
 * @param {any} res
 * @param {string} userId
 * @returns {string} the session id
 */
export function startAccountSession(config, res, userId) {
  const sid = randomBytes(16).toString('base64url');
  setAccountCookie(
    config,
    res,
    COOKIE_SESSION,
    seal(config.keyEncryptionSecret, 'account-session', {
      userId,
      sid,
      exp: Date.now() + ACCOUNT_SESSION_MS,
    }),
    ACCOUNT_SESSION_MS / 1000,
  );
  markFresh(config, res, userId);
  return sid;
}

/** The sealed offer of an invitation to a signed-in person (src/web/account.js, /account/join). */
export const COOKIE_INVITE_ACCEPT = 'tunnus_invite_accept';
