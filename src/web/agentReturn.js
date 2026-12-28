import { parseCookies, seal, unseal } from './sealed.js';
import { clearAccountCookie, setAccountCookie } from './accountSession.js';

/**
 * "Create a new agent" from the identity step (docs/agent-accounts-plan.md, "Sign-in 2"). The link
 * opens the agent form on the account page and remembers the sign-in it came from: a sealed cookie
 * with the interaction id and the owner's account id, for 10 minutes. After the agent is created,
 * the account page may send the person back to that same identity step, where the new agent is
 * listed, but only when the account page is open for the same owner and the sign-in is still open.
 *
 * Only an interaction id and an account id are stored, and the way back is always built from the
 * interaction id and the configured base path, so no free URL can be a target (no open redirect).
 */

/** Set when the person comes from the identity step; read after an agent is created. */
export const COOKIE_AGENT_RETURN = 'tunnus_agent_return';
const RETURN_PURPOSE = 'agent-return';
const RETURN_MAX_SEC = 600;
const UID = /^[A-Za-z0-9_-]{10,128}$/;

/**
 * @param {any} config
 * @param {any} res
 * @param {{ uid: string, ownerId: string }} p the identity step's interaction id and the owner
 */
export function rememberAgentReturn(config, res, { uid, ownerId }) {
  if (!UID.test(uid)) throw new Error('invalid interaction id');
  setAccountCookie(
    config,
    res,
    COOKIE_AGENT_RETURN,
    seal(config.keyEncryptionSecret, RETURN_PURPOSE, {
      interaction: uid,
      owner: ownerId,
      exp: Date.now() + RETURN_MAX_SEC * 1000,
    }),
    RETURN_MAX_SEC,
  );
}

/**
 * The remembered sign-in, or null when there is none, it is tampered with, or it has expired
 * (`unseal` checks the expiry). Does not clear the cookie.
 * @param {any} config
 * @param {any} req
 * @returns {{ interaction: string, owner: string } | null}
 */
export function readAgentReturn(config, req) {
  const cookies = parseCookies(String(req.headers.cookie ?? ''));
  const back = unseal(config.keyEncryptionSecret, RETURN_PURPOSE, cookies[COOKIE_AGENT_RETURN]);
  if (!back || typeof back.interaction !== 'string' || !UID.test(back.interaction)) return null;
  if (typeof back.owner !== 'string' || back.owner.length === 0) return null;
  return { interaction: back.interaction, owner: back.owner };
}

/**
 * @param {any} config
 * @param {any} res
 */
export function clearAgentReturn(config, res) {
  clearAccountCookie(config, res, COOKIE_AGENT_RETURN);
}

/**
 * Whether the identity step is still open for this owner: the interaction exists, the owner's
 * sign-in is the one in it, the identity prompt is the one waiting, and neither the identity answer
 * nor an agent answer has been finished yet.
 * @param {any} provider
 * @param {string} uid
 * @param {string} ownerId
 * @returns {Promise<boolean>}
 */
export async function identityStepOpen(provider, uid, ownerId) {
  const it = await provider.Interaction.find(uid);
  if (!it) return false;
  if (it.session?.accountId !== ownerId) return false;
  if (it.prompt?.name !== 'identity') return false;
  if (it.result?.agent || it.result?.identity) return false;
  return true;
}
