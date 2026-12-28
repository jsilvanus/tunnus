import { parseCookies, seal, unseal } from './sealed.js';
import { clearAccountCookie, setAccountCookie } from './accountSession.js';

/**
 * "Create a new agent" from the identity step (docs/agent-accounts-plan.md, "Sign-in 2"). The link
 * opens the agent form on the account page and remembers which sign-in it came from: a sealed
 * cookie with the interaction id, for 10 minutes. After the agent is created, the account page
 * sends the person back to that same identity step, where the new agent is listed.
 *
 * Only an interaction id is ever stored, and the way back is always built from that id and the
 * configured base path, so no free URL can be a target (no open redirect).
 */

/** Set when the person comes from the identity step; read after an agent is created. */
export const COOKIE_AGENT_RETURN = 'tunnus_agent_return';
const RETURN_PURPOSE = 'agent-return';
const RETURN_MAX_SEC = 600;
const UID = /^[A-Za-z0-9_-]{10,128}$/;

/**
 * @param {any} config
 * @param {any} res
 * @param {string} uid the interaction id of the identity step
 */
export function rememberAgentReturn(config, res, uid) {
  if (!UID.test(uid)) throw new Error('invalid interaction id');
  setAccountCookie(
    config,
    res,
    COOKIE_AGENT_RETURN,
    seal(config.keyEncryptionSecret, RETURN_PURPOSE, {
      interaction: uid,
      exp: Date.now() + RETURN_MAX_SEC * 1000,
    }),
    RETURN_MAX_SEC,
  );
}

/**
 * The identity step to return to after an agent is created, or null when there is none (or it has
 * expired). The cookie is cleared once it is read.
 * @param {any} config
 * @param {any} req
 * @param {any} res
 * @returns {string | null}
 */
export function agentReturnPath(config, req, res) {
  const cookies = parseCookies(String(req.headers.cookie ?? ''));
  if (!cookies[COOKIE_AGENT_RETURN]) return null;
  const back = unseal(config.keyEncryptionSecret, RETURN_PURPOSE, cookies[COOKIE_AGENT_RETURN]);
  clearAccountCookie(config, res, COOKIE_AGENT_RETURN);
  if (!back || typeof back.interaction !== 'string' || !UID.test(back.interaction)) return null;
  return `${config.basePath}/interaction/${back.interaction}`;
}
