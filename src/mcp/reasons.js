import { t } from '../i18n.js';

/**
 * Reasons a check gives when it refuses an entry (src/mcp/checks.js, src/mcp/commitRun.js). A reason
 * is a message key with its parameters, never a sentence: the Changes page translates it into the
 * page's language, and MCP and CLI replies render it in English (`reasonText`). Every key needs a
 * message in each locale (test/mcp.reasons.test.js). Parameters are names, entry numbers ("#5") and
 * group names; never a user id, an address or a person's name.
 */

/**
 * @typedef {{ key: string, params: Record<string, string | number> }} Reason
 */

/**
 * @param {string} key
 * @param {Record<string, string | number>} [params]
 * @returns {Reason}
 */
export function reason(key, params = {}) {
  return { key, params };
}

/**
 * The text of a reason. `translate` is the page's translator (key, vars); the default is English.
 * A plain string (an older stored reason) is returned as it is.
 * @param {Reason | string} item
 * @param {(key: string, vars: Record<string, string>) => string} [translate]
 * @returns {string}
 */
export function reasonText(item, translate = (key, vars) => t('en', key, vars)) {
  if (typeof item === 'string') return item;
  /** @type {Record<string, string>} */
  const vars = {};
  for (const [name, value] of Object.entries(item.params ?? {})) vars[name] = String(value);
  return translate(item.key, vars);
}

/**
 * Every reason key the checks and the run can give. A new key goes here and into all three locales.
 * @type {readonly string[]}
 */
export const REASON_KEYS = Object.freeze([
  'check_unknown_operation',
  'check_missing_param',
  'check_path_schema',
  'check_body_missing',
  'check_body_schema',
  'check_user_deleted_by',
  'check_user_missing',
  'check_address_taken',
  'check_agent_no_membership',
  'check_already_member',
  'check_not_member',
  'check_group_deleted_by',
  'check_group_missing',
  'check_group_exists',
  'check_admin_no_agents',
  'check_invitable_privileged',
  'check_member_missing',
  'check_rule_needs_source',
  'check_rule_needs_implied',
  'check_rule_same_groups',
  'check_rule_deleted_earlier',
  'check_rule_not_found',
  'check_invitation_not_found',
  'check_key_not_found',
  'check_client_missing',
  'check_service_exists',
  'check_service_missing',
  'check_unavailable',
  'check_self_delete',
  'check_needs_unselected',
  'check_label_moved',
]);
