import { parseCookies, seal, unseal } from './sealed.js';
import { clearAccountCookie, setAccountCookie } from './accountSession.js';

/**
 * Sign-in that leads back to the Changes page (`<base>/account/changes`). A signed-out visitor who
 * opens that page is sent to sign in; the page is remembered in a sealed cookie, and the sign-in
 * (code or passkey) goes there. Only that fixed page can be the target: no open redirect.
 */

/** Set when a signed-out visitor is sent to sign in from this page; read after the sign-in. */
export const COOKIE_RETURN = 'tunnus_acct_return';
const RETURN_PURPOSE = 'account-return';
const RETURN_TARGET = 'changes';
const RETURN_MAX_SEC = 600;

/** @param {{ basePath: string }} config */
export const changesPath = (config) => `${config.basePath}/account/changes`;

/**
 * Remember that the visitor came for the Changes page, so that signing in leads back there.
 * @param {any} config
 * @param {any} res
 */
export function rememberChangesReturn(config, res) {
  setAccountCookie(
    config,
    res,
    COOKIE_RETURN,
    seal(config.keyEncryptionSecret, RETURN_PURPOSE, {
      target: RETURN_TARGET,
      exp: Date.now() + RETURN_MAX_SEC * 1000,
    }),
    RETURN_MAX_SEC,
  );
}

/**
 * Where a successful sign-in goes. Only the fixed Changes page or the account page; the remembered
 * value is sealed, and the cookie is cleared once it is read.
 * @param {any} config
 * @param {any} req
 * @param {any} res
 * @returns {string}
 */
export function afterSignInPath(config, req, res) {
  const cookies = parseCookies(String(req.headers.cookie ?? ''));
  const back = unseal(config.keyEncryptionSecret, RETURN_PURPOSE, cookies[COOKIE_RETURN]);
  if (cookies[COOKIE_RETURN]) clearAccountCookie(config, res, COOKIE_RETURN);
  return back?.target === RETURN_TARGET ? changesPath(config) : `${config.basePath}/account`;
}
