/**
 * Pure rules for agent accounts (docs/agent-accounts-plan.md). No database access here, so that
 * accounts.js, agents.js and the tests can all use them without an import cycle.
 */

/** Placeholder mailbox of every agent: `agent-<id>@agents.invalid`. Never sent, never accepted. */
export const AGENT_EMAIL_SUFFIX = '@agents.invalid';

/** Name parts (split on these characters) that mark a group as privileged. */
const PRIVILEGED_PARTS = new Set(['admin', 'admins', 'superuser', 'owner']);

/**
 * Whether an agent may hold a group. An explicit `agents_allowed` value decides, except that the
 * group named exactly `admin` is always refused (the account pages treat it as Tunnus admin).
 * When the column is NULL, any name part (split on `/ . _ @ -`, case-insensitive) that is
 * `admin`, `admins`, `superuser` or `owner` refuses the group.
 * @param {string} name
 * @param {boolean | null | undefined} agentsAllowed
 * @returns {boolean}
 */
export function isGroupAllowedForAgents(name, agentsAllowed) {
  if (name === 'admin') return false;
  if (agentsAllowed === true) return true;
  if (agentsAllowed === false) return false;
  return !hasPrivilegedPart(name);
}

/**
 * True when a name has a privileged part: one of `admin`, `admins`, `superuser` or `owner` between
 * the separators `/ . _ @ -`, case-insensitive. Used for agents (above) and for invitable groups
 * (src/inviteRules.js).
 * @param {string} name
 * @returns {boolean}
 */
export function hasPrivilegedPart(name) {
  return name
    .toLowerCase()
    .split(/[/._@-]/)
    .some((part) => PRIVILEGED_PARTS.has(part));
}

/**
 * True for an address in the agent placeholder domain. People can never sign in with one, and
 * no one can create one by hand.
 * @param {unknown} email
 * @returns {boolean}
 */
export function isReservedAgentEmail(email) {
  return typeof email === 'string' && email.trim().toLowerCase().endsWith(AGENT_EMAIL_SUFFIX);
}

/**
 * The agent's own confirmed address, for display and claims. It is never a sign-in address.
 * Returns the address, or null for a person, for an agent with no confirmed address, and for the
 * placeholder (docs/agent-accounts-plan.md, "Optional email address").
 * @param {{ account_type?: string, email?: unknown } | null | undefined} user
 * @returns {string | null}
 */
export function agentAddressOf(user) {
  if (user?.account_type !== 'agent') return null;
  if (typeof user.email !== 'string' || user.email.length === 0) return null;
  return isReservedAgentEmail(user.email) ? null : user.email;
}

/** The error code for any attempt to give an agent a person's rights (409 in the admin API). */
export const AGENT_ACCOUNT_CODE = 'agent_account';

/**
 * Thrown when a person's right (a group membership, an admin token, admin status, an identity
 * link) is about to be given to an agent. Maps to 409 `agent_account` in the admin API.
 */
export class AgentAccountError extends Error {
  /** @param {string} [message] */
  constructor(message = 'This right cannot be given to an agent account') {
    super(message);
    this.name = 'AgentAccountError';
    this.code = AGENT_ACCOUNT_CODE;
    this.status = 409;
  }
}

/**
 * The database raises `agent_account` (SQLSTATE 23514) from the triggers in migration 023. True
 * for that error, so the caller can answer 409 instead of 500.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isAgentAccountDbError(err) {
  const e = /** @type {{ code?: unknown, message?: unknown } | null} */ (err);
  return e?.code === '23514' && e.message === AGENT_ACCOUNT_CODE;
}
