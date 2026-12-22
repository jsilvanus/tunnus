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
  return !name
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
 * The address an agent may show and sign in with never: only the confirmed address of an agent
 * counts. Returns the address, or null for a person, for an agent with no confirmed address, and
 * for the placeholder (docs/agent-accounts-plan.md, "Optional email address").
 * @param {{ account_type?: string, email?: unknown } | null | undefined} user
 * @returns {string | null}
 */
export function agentAddressOf(user) {
  if (user?.account_type !== 'agent') return null;
  if (typeof user.email !== 'string' || user.email.length === 0) return null;
  return isReservedAgentEmail(user.email) ? null : user.email;
}
