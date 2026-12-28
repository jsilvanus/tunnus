import { isAccountUsable, loadUser } from './accounts.js';
import { listAgents, mayOwnAgents } from './agents.js';
import { agentSignInProblem } from './agentLogins.js';
import { clientAcceptsAgents, requestedResources } from './oidc/agentAccess.js';

/**
 * "Continue as" an agent in the owner's own browser (docs/agent-accounts-plan.md, phase 5). The
 * same rule decides on the continue page, when the owner chooses, and again when the sign-in
 * resumes, so all three live here.
 *
 * The owner's session stays as it is. The tokens are the agent's, and the agent is signed in only
 * through a throwaway session for that one authorization (see src/oidc/provider.js).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether this request may end with an agent instead of the owner. Looks only at the request and
 * the owner's login time; the database checks are in continueAsRefusal.
 *
 * It does not need `offline_access` or `mcp`: a sign-in without them ends with the agent's own
 * access token, which needs no refresh token. It refuses a prompt for `login`, a code flow
 * other than `code`, and the request parameters that would make oidc-provider ask the owner again
 * (`id_token_hint`, `claims`, `authorization_details`, and a `max_age` the owner's login is past).
 * @param {{
 *   agents: { enabled?: boolean, resourceUrls?: string[] } | undefined,
 *   client: any,
 *   params: Record<string, any> | undefined,
 *   loginTs?: number,
 *   now?: number,
 * }} input `params` is the interaction's params; `loginTs` is the owner's session login time (epoch seconds)
 * @returns {boolean}
 */
export function continueAsQualifies({ agents, client, params, loginTs, now }) {
  if (!agents?.enabled || !client || !params) return false;
  const prompts = String(params.prompt ?? '')
    .split(' ')
    .filter(Boolean);
  if (prompts.includes('login')) return false;
  if (params.response_type !== 'code') return false;
  if (
    params.id_token_hint !== undefined ||
    params.claims !== undefined ||
    params.authorization_details !== undefined
  ) {
    return false;
  }
  if (params.max_age !== undefined) {
    const maxAge = Number(params.max_age);
    const at = now ?? Math.floor(Date.now() / 1000);
    if (!Number.isFinite(maxAge) || typeof loginTs !== 'number') return false;
    if (loginTs + maxAge <= at) return false;
  }
  return clientAcceptsAgents({
    client,
    resources: requestedResources({ params }),
    agents,
  });
}

/**
 * The owner-side checks, from the database, for one agent. Null when the agent may be used for
 * this request; otherwise the reason (which the callers do not show): owner_unusable,
 * not_qualified, agent_unusable, feature_off or client_refused.
 *
 * The agent must belong to the owner. Another person's agent, an unknown id and a malformed id
 * all give agent_unusable, so a forged form cannot tell them apart.
 * @param {import('pg').Pool} pool
 * @param {{
 *   agents: { enabled?: boolean, resourceUrls?: string[] } | undefined,
 *   client: any,
 *   params: Record<string, any> | undefined,
 *   ownerId: string,
 *   loginTs?: number,
 *   agentId: string,
 * }} input
 * @returns {Promise<string | null>}
 */
export async function continueAsRefusal(
  pool,
  { agents, client, params, ownerId, loginTs, agentId },
) {
  const owner = await loadUser(pool, ownerId);
  if (!owner || owner.account_type !== 'person' || !isAccountUsable(owner)) {
    return 'owner_unusable';
  }
  if (!continueAsQualifies({ agents, client, params, loginTs })) return 'not_qualified';
  if (!UUID.test(String(agentId))) return 'agent_unusable';
  const agent = await loadUser(pool, agentId);
  if (!agent || agent.account_type !== 'agent' || agent.owner?.id !== ownerId) {
    return 'agent_unusable';
  }
  return agentSignInProblem(pool, {
    agents: agents ?? { enabled: false },
    agentId,
    client,
    resources: requestedResources({ params }),
  });
}

/**
 * The agents the owner may continue as on the continue page: none unless the request qualifies and
 * the owner is a usable person. Only agents that are active now, as the owner's list shows them.
 * @param {import('pg').Pool} pool
 * @param {{
 *   agents: { enabled?: boolean, resourceUrls?: string[] } | undefined,
 *   client: any,
 *   params: Record<string, any> | undefined,
 *   ownerId: string,
 *   loginTs?: number,
 * }} input
 * @returns {Promise<{ id: string, name: string }[]>}
 */
export async function continueAsAgentsFor(pool, { agents, client, params, ownerId, loginTs }) {
  if (!agents?.enabled) return [];
  const owner = await loadUser(pool, ownerId);
  if (!owner || owner.account_type !== 'person' || !isAccountUsable(owner)) return [];
  if (!continueAsQualifies({ agents, client, params, loginTs })) return [];
  const list = await listAgents(pool, ownerId);
  return list
    .filter((a) => a.state === 'active' && a.active)
    .map((a) => ({ id: a.id, name: a.name }));
}

/**
 * Whether the identity step (docs/agent-accounts-plan.md, "Sign-in 2") is shown after a sign-in:
 * the person may choose between their own rights and one of their agents. It needs the same
 * request rules as "Continue as", and either a usable agent or the right to create one (`mcp` in
 * the request and an owner who may own agents).
 * @param {import('pg').Pool} pool
 * @param {{
 *   config: { agents: any, [key: string]: any },
 *   client: any,
 *   params: Record<string, any> | undefined,
 *   accountId: string,
 *   loginTs?: number,
 * }} input
 * @returns {Promise<boolean>}
 */
export async function identityChoiceOffered(pool, { config, client, params, accountId, loginTs }) {
  const agents = config.agents;
  if (!continueAsQualifies({ agents, client, params, loginTs })) return false;
  const user = await loadUser(pool, accountId);
  if (!user || user.account_type !== 'person' || !isAccountUsable(user)) return false;
  const list = await listAgents(pool, accountId);
  if (list.some((a) => a.state === 'active' && a.active)) return true;
  const scopes = String(params?.scope ?? '').split(' ');
  return scopes.includes('mcp') && (await mayOwnAgents(pool, accountId, { config })) === null;
}
