import { isGroupAllowedForAgents } from '../agentRules.js';
import { t } from '../i18n.js';

/**
 * Readable sentences for staged entries (docs/cli-mcp.md, "Readable sentences"). Every mutative
 * operation exposed to MCP has a builder here and a `mcp_sentence_<operationId>` message in every
 * locale (src/i18n.js); a test fails when one is missing. The sentences never carry secrets:
 * only names of the fields a body changes, never their values (except for enums and booleans).
 *
 * The caller decides how people, groups and free text show, through a "view":
 *   user(value)  -> how a user reference shows
 *   text(value)  -> how a free-text value shows (a display name, an address)
 *   group(value) -> how a group name or id shows
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /@/;
const REFERENCE = /^(pseudo|ref):/;
const REDACTED = 'redacted';

/** @param {unknown} value */
const str = (value) => (value === undefined || value === null ? '' : String(value));

/** @param {unknown} value */
const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Fields whose value is shown: they are enums or booleans, never personal data. */
const SHOWN_VALUE_FIELDS = new Set(['status', 'is_admin']);

/**
 * The names of the fields a body sets. Only `status` and `is_admin` also show their value.
 * @param {Record<string, unknown>} body
 */
function fieldsOf(body) {
  return Object.keys(body)
    .map((key) => (SHOWN_VALUE_FIELDS.has(key) ? `${key} ${str(body[key])}` : key))
    .join(', ');
}

/**
 * @typedef {{
 *   params: Record<string, any>,
 *   body: Record<string, any>,
 *   command: string,
 *   operationId: string,
 *   user: (value: unknown) => string,
 *   text: (value: unknown) => string,
 *   group: (value: unknown) => string,
 *   tr: (key: string, vars?: Record<string, string>) => string,
 * }} Ctx
 */

/**
 * The agents part of a group sentence: explicit true/false, or what the name rule gives for the name.
 * @param {unknown} agentsAllowed
 * @param {string} name
 * @param {Ctx} ctx
 */
function agentsPart(agentsAllowed, name, ctx) {
  if (agentsAllowed === true) return ctx.tr('mcp_part_agents_allowed');
  if (agentsAllowed === false) return ctx.tr('mcp_part_agents_refused');
  const outcome = isGroupAllowedForAgents(name, null)
    ? ctx.tr('mcp_part_rule_allows')
    : ctx.tr('mcp_part_rule_refuses');
  return ctx.tr('mcp_part_agents_rule', { outcome });
}

/** @param {Ctx} ctx */
const groupRef = (ctx) => ctx.group(ctx.params.groupId);

/** @type {Record<string, (ctx: Ctx) => string>} */
export const SENTENCE_BUILDERS = {
  createUser: (c) =>
    c.tr('mcp_sentence_createUser', {
      who: c.text(c.body.display_name ?? c.body.email ?? '') || c.tr('mcp_part_a_user'),
    }),
  updateUser: (c) =>
    c.tr('mcp_sentence_updateUser', { user: c.user(c.params.userId), fields: fieldsOf(c.body) }),
  deleteUser: (c) => c.tr('mcp_sentence_deleteUser', { user: c.user(c.params.userId) }),
  revokeUserSessions: (c) =>
    c.tr('mcp_sentence_revokeUserSessions', { user: c.user(c.params.userId) }),
  grantMembership: (c) =>
    c.tr('mcp_sentence_grantMembership', {
      user: c.user(c.params.userId),
      group: groupRef(c),
    }),
  revokeMembership: (c) =>
    c.tr('mcp_sentence_revokeMembership', {
      user: c.user(c.params.userId),
      group: groupRef(c),
    }),
  createGroup: (c) => {
    const name = str(c.body.name);
    const members = Array.isArray(c.body.members) ? c.body.members : [];
    return c.tr('mcp_sentence_createGroup', {
      group: c.group(name),
      agents: agentsPart(c.body.agents_allowed, name, c),
      invitable: c.body.invitable === true ? `, ${c.tr('mcp_part_invitable')}` : '',
      members:
        members.length > 0
          ? `, ${c.tr('mcp_part_members', { list: members.map((m) => c.user(m)).join(', ') })}`
          : '',
    });
  },
  updateGroup: (c) => {
    const parts = [];
    const finalName = str(
      c.body.name ?? (typeof c.params.groupId === 'string' ? c.params.groupId : ''),
    );
    if (c.body.name !== undefined)
      parts.push(c.tr('mcp_part_rename', { name: c.group(c.body.name) }));
    if (c.body.agents_allowed !== undefined) {
      parts.push(agentsPart(c.body.agents_allowed, finalName, c));
    }
    if (c.body.description !== undefined) parts.push(c.tr('mcp_part_description'));
    if (c.body.invitable !== undefined) {
      parts.push(
        c.body.invitable === true ? c.tr('mcp_part_invitable') : c.tr('mcp_part_not_invitable'),
      );
    }
    return c.tr('mcp_sentence_updateGroup', { group: groupRef(c), changes: parts.join(', ') });
  },
  deleteGroup: (c) => c.tr('mcp_sentence_deleteGroup', { group: groupRef(c) }),
  createGroupRule: (c) => {
    const sources = [
      ...(Array.isArray(c.body.source_groups) ? c.body.source_groups : []),
      ...(c.body.source_group !== undefined ? [c.body.source_group] : []),
    ];
    const implied = [
      ...(Array.isArray(c.body.implied_groups) ? c.body.implied_groups : []),
      ...(c.body.implied_group !== undefined ? [c.body.implied_group] : []),
    ];
    return c.tr('mcp_sentence_createGroupRule', {
      sources: sources.map((g) => c.group(g)).join(', '),
      implied: implied.map((g) => c.group(g)).join(', '),
    });
  },
  deleteGroupRule: (c) => c.tr('mcp_sentence_deleteGroupRule', { id: str(c.params.ruleId) }),
  revokeInvitation: (c) =>
    c.tr('mcp_sentence_revokeInvitation', { id: str(c.params.invitationId) }),
  rotateKeys: (c) => c.tr('mcp_sentence_rotateKeys'),
  retireKey: (c) => c.tr('mcp_sentence_retireKey', { kid: str(c.params.kid) }),
  putClient: (c) => c.tr('mcp_sentence_putClient', { client: str(c.params.clientId) }),
  updateClient: (c) =>
    c.tr('mcp_sentence_updateClient', { client: str(c.params.clientId), fields: fieldsOf(c.body) }),
  deleteClient: (c) => c.tr('mcp_sentence_deleteClient', { client: str(c.params.clientId) }),
  rotateClientSecret: (c) =>
    c.tr('mcp_sentence_rotateClientSecret', { client: str(c.params.clientId) }),
  adoptClient: (c) => c.tr('mcp_sentence_adoptClient', { client: str(c.params.clientId) }),
  createService: (c) => c.tr('mcp_sentence_createService', { service: str(c.params.serviceId) }),
  putService: (c) => c.tr('mcp_sentence_putService', { service: str(c.params.serviceId) }),
  updateService: (c) =>
    c.tr('mcp_sentence_updateService', {
      service: str(c.params.serviceId),
      fields: fieldsOf(c.body),
    }),
  deleteService: (c) => c.tr('mcp_sentence_deleteService', { service: str(c.params.serviceId) }),
};

/**
 * One sentence for one stored entry. An operation without a builder gets the fallback sentence,
 * which names only the operation's command.
 * @param {{ operationId: string, command?: string, params?: unknown, body?: unknown }} item
 * @param {{
 *   locale?: string,
 *   user?: (value: unknown) => string,
 *   text?: (value: unknown) => string,
 *   group?: (value: unknown) => string,
 * }} [options]
 * @returns {string}
 */
export function describeEntry(item, options = {}) {
  const locale = /** @type {any} */ (options.locale ?? 'en');
  const tr = (/** @type {string} */ key, /** @type {Record<string, string>} */ vars = {}) =>
    t(locale, key, vars);
  const builder = SENTENCE_BUILDERS[item.operationId];
  if (!builder) {
    // The command is a fixed name from the API spec; a restricted view still hides any address or id in it.
    const showCommand = options.group ?? ((/** @type {unknown} */ v) => str(v));
    return tr('mcp_sentence_fallback', { command: showCommand(item.command ?? item.operationId) });
  }
  /** @type {Ctx} */
  const ctx = {
    params: isPlainObject(item.params) ? /** @type {any} */ (item.params) : {},
    body: isPlainObject(item.body) ? /** @type {any} */ (item.body) : {},
    command: str(item.command),
    operationId: item.operationId,
    user: options.user ?? ((value) => str(value)),
    text: options.text ?? ((value) => str(value)),
    group: options.group ?? ((value) => str(value)),
    tr,
  };
  return builder(ctx);
}

/**
 * How values show in restricted identity modes: a pseudo:/ref: reference the client may use is shown
 * as it is; anything that looks like an address or a user id is replaced by the fixed redacted value.
 * Group names are not identities, but an address or an id is never shown in a sentence.
 * @param {unknown} value
 * @returns {string}
 */
export function restrictedText(value) {
  const text = str(value);
  if (REFERENCE.test(text)) return text;
  if (UUID.test(text) || EMAIL.test(text)) return REDACTED;
  return text;
}

/**
 * Free text in restricted modes (a display name, an address, any value a person may be named by):
 * only a pseudo:/ref: reference shows; everything else is the redacted value.
 * @param {unknown} value
 * @returns {string}
 */
export function restrictedFreeText(value) {
  const text = str(value);
  return REFERENCE.test(text) ? text : REDACTED;
}

/**
 * The user references a set of entries mention, so that their labels can be looked up once.
 * @param {Array<{ params?: any, body?: any }>} items
 * @returns {string[]}
 */
export function userRefsOf(items) {
  /** @type {Set<string>} */
  const refs = new Set();
  for (const item of items) {
    const userId = item.params?.userId;
    if (typeof userId === 'string' && userId) refs.add(userId);
    if (Array.isArray(item.body?.members)) {
      for (const member of item.body.members) if (typeof member === 'string') refs.add(member);
    }
  }
  return [...refs];
}

/**
 * Sentences for a list of stored entries, in the same order. Open mode shows each person's display
 * name (looked up with `callApi`, falling back to the reference itself). Restricted modes show the
 * caller's own references (`representUser`) and nothing else that identifies a person.
 * @param {any[]} items
 * @param {{
 *   locale?: string,
 *   mode?: 'open' | 'pseudo_ref' | 'ref_only',
 *   callApi?: (op: any, args: { params: Record<string, unknown> }) => Promise<{ body: any }>,
 *   getUserOp?: any,
 *   representUser?: (value: string) => Promise<string>,
 * }} [options]
 * @returns {Promise<string[]>}
 */
export async function sentencesFor(items, options = {}) {
  const mode = options.mode ?? 'open';
  const refs = userRefsOf(items);
  /** @type {Map<string, string>} */
  const labels = new Map();
  for (const ref of refs) {
    labels.set(ref, await labelFor(ref, mode, options));
  }
  const user = (/** @type {unknown} */ value) => {
    const key = str(value);
    if (labels.has(key)) return /** @type {string} */ (labels.get(key));
    return mode === 'open' ? key : restrictedFreeText(key);
  };
  const text = mode === 'open' ? (/** @type {unknown} */ v) => str(v) : restrictedFreeText;
  const group = mode === 'open' ? (/** @type {unknown} */ v) => str(v) : restrictedText;
  return items.map((item) => describeEntry(item, { locale: options.locale, user, text, group }));
}

/**
 * @param {string} ref
 * @param {'open' | 'pseudo_ref' | 'ref_only'} mode
 * @param {{ callApi?: any, getUserOp?: any, representUser?: (value: string) => Promise<string> }} options
 */
async function labelFor(ref, mode, options) {
  if (mode === 'open') {
    if (!options.callApi || !options.getUserOp) return ref;
    try {
      const res = await options.callApi(options.getUserOp, { params: { userId: ref } });
      const name = res?.body?.display_name;
      return typeof name === 'string' && name ? name : str(res?.body?.email ?? ref);
    } catch {
      return ref;
    }
  }
  if (REFERENCE.test(ref)) return ref;
  if (!UUID.test(ref) || !options.representUser) return REDACTED;
  try {
    return restrictedFreeText(await options.representUser(ref));
  } catch {
    return REDACTED;
  }
}
