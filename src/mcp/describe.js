import { isGroupAllowedForAgents } from '../agentRules.js';
import { t } from '../i18n.js';

/**
 * Readable sentences for staged entries (docs/cli-mcp.md, "Readable sentences"). Every mutative
 * operation exposed to MCP has a builder here and a `mcp_sentence_<operationId>` message in every
 * locale (src/i18n.js); a test fails when one is missing.
 *
 * A sentence must not hide what the entry does, so every field of the body is shown with its value,
 * as `field = value`. Secrets are never shown: they read "with a secret supplied by the requester".
 * Any body field a template did not show is listed after the sentence (the backstop in
 * `describeEntry`), so a new body property cannot be left out silently.
 *
 * The caller decides how people, groups, free text and ids show, through a "view":
 *   user(value)        -> a user reference
 *   person(name, mail) -> a person's name and address, as one label
 *   text(value)        -> a free-text value (a display name, a redirect URI, an address)
 *   raw(value)         -> an enum, date or identifier of a client or service
 *   group(value)       -> a group name or numeric id
 *   groupName(value)   -> the name a group reference resolves to (for a name rule; not shown as such)
 *
 * Restricted identity modes give only references, booleans and enums (see `restrictedText`).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /@/;
const REFERENCE = /^(pseudo|ref):/;
const REDACTED = 'redacted';
/** Control and bidirectional-formatting characters: never shown in a sentence. */
const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const MAX_DEPTH = 4;

/** Values shown as they are (no view): booleans, enums, dates and identifiers of clients and services. */
const RAW_KEYS = new Set([
  'status',
  'is_admin',
  'account_type',
  'token_endpoint_auth_method',
  'grant_types',
  'response_types',
  'id_token_signed_response_alg',
  'identity_mode',
  'first_party',
  'allow_anonymous',
  'allow_agents',
  'always_include_groups',
  'backchannel_logout_session_required',
  'disabled',
  'revoke_tokens',
  'invitable',
  'agents_allowed',
  'expires_in_days',
  'activates_at',
  'disables_at',
  'type',
  'id',
]);
/** Body fields that name groups, and fields that name people. */
const GROUP_KEYS = new Set([
  'groups',
  'group',
  'source_group',
  'source_groups',
  'implied_group',
  'implied_groups',
]);
const USER_KEYS = new Set(['members', 'user_id']);
/** Fields that never show their value. */
const SECRET_KEY = /(secret|password|private|api_?key)/i;
const TOKEN_KEY = /(^|_)token$/;

/** @param {unknown} value */
const str = (value) => (value === undefined || value === null ? '' : String(value));

/** @param {unknown} value */
const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Strip control and bidirectional characters, and collapse white space: a value must not be able to
 * reorder or hide the text around it.
 * @param {string} text
 */
export function cleanText(text) {
  return text.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * @param {string} key
 * @param {unknown} value
 */
function isSecret(key, value) {
  return typeof value === 'string' && (SECRET_KEY.test(key) || TOKEN_KEY.test(key));
}

/**
 * @typedef {{
 *   params: Record<string, any>,
 *   body: Record<string, any>,
 *   command: string,
 *   operationId: string,
 *   seen: Set<string>,
 *   user: (value: unknown) => string,
 *   person: (name: unknown, mail: unknown) => string,
 *   text: (value: unknown) => string,
 *   raw: (value: unknown) => string,
 *   group: (value: unknown) => string,
 *   groupName: (value: unknown) => string,
 *   tr: (key: string, vars?: Record<string, string>) => string,
 *   value: (key: string, value: unknown, depth?: number) => string,
 *   pairs: (keys: string[]) => string,
 * }} Ctx
 */

/**
 * One field's value, shown by its kind. Secrets are masked; nested objects are shown key by key.
 * @param {string} key
 * @param {unknown} value
 * @param {Ctx} c
 * @param {number} depth
 * @returns {string}
 */
function valueText(key, value, c, depth = 0) {
  // `agents_allowed: null` is the default: the name rule decides.
  if (value === null && key === 'agents_allowed') return c.tr('mcp_value_rule');
  if (value === undefined || value === null) return c.tr('mcp_value_none');
  if (isSecret(key, value)) return c.tr('mcp_value_secret');
  if (key === 'jwks') return c.tr('mcp_value_keys');
  if (Array.isArray(value)) {
    if (value.length === 0) return c.tr('mcp_value_none');
    return value.map((v) => valueText(key, v, c, depth + 1)).join(', ');
  }
  if (isPlainObject(value)) {
    if (depth >= MAX_DEPTH) return c.tr('mcp_value_keys');
    const inner = Object.entries(/** @type {Record<string, unknown>} */ (value))
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}: ${valueText(k, v, c, depth + 1)}`);
    return `{${inner.join(', ')}}`;
  }
  if (GROUP_KEYS.has(key)) return c.group(value);
  if (USER_KEYS.has(key)) return c.user(value);
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (RAW_KEYS.has(key)) return c.raw(value);
  return c.text(value);
}

/**
 * @param {Ctx} c
 * @param {string[]} keys
 */
function pairsOf(c, keys) {
  return keys
    .filter((key) => c.body[key] !== undefined)
    .map((key) => {
      c.seen.add(key);
      return `${key} = ${valueText(key, c.body[key], c)}`;
    })
    .join(', ');
}

/**
 * The agents part of a group sentence when the body leaves agents_allowed to the name rule.
 * @param {string} name
 * @param {Ctx} c
 */
function ruleClause(name, c) {
  const outcome = isGroupAllowedForAgents(name, null)
    ? c.tr('mcp_part_rule_allows')
    : c.tr('mcp_part_rule_refuses');
  return c.tr('mcp_part_agents_rule', { outcome });
}

/** @param {Ctx} c */
const groupRef = (c) => c.group(c.params.groupId);

/** @type {Record<string, (c: Ctx) => string>} */
export const SENTENCE_BUILDERS = {
  createUser: (c) =>
    c.tr('mcp_sentence_createUser', {
      who: c.person(c.body.display_name, c.body.email) || c.tr('mcp_part_a_user'),
      fields: pairsOf(c, Object.keys(c.body)),
    }),
  updateUser: (c) =>
    c.tr('mcp_sentence_updateUser', {
      user: c.user(c.params.userId),
      fields: pairsOf(c, Object.keys(c.body)),
    }),
  deleteUser: (c) => c.tr('mcp_sentence_deleteUser', { user: c.user(c.params.userId) }),
  revokeUserSessions: (c) =>
    c.tr('mcp_sentence_revokeUserSessions', { user: c.user(c.params.userId) }),
  grantMembership: (c) =>
    c.tr('mcp_sentence_grantMembership', { user: c.user(c.params.userId), group: groupRef(c) }),
  revokeMembership: (c) =>
    c.tr('mcp_sentence_revokeMembership', { user: c.user(c.params.userId), group: groupRef(c) }),
  createGroup: (c) => {
    const name = str(c.body.name);
    const rule = c.body.agents_allowed === undefined ? `, ${ruleClause(name, c)}` : '';
    return c.tr('mcp_sentence_createGroup', {
      group: c.group(name),
      fields: pairsOf(c, Object.keys(c.body)),
      rule,
    });
  },
  updateGroup: (c) => {
    // The name the group has after the change; a numeric id resolves to the group's name first.
    const finalName = c.body.name !== undefined ? str(c.body.name) : c.groupName(c.params.groupId);
    // The name rule decides agents when the body says so (null), or when a rename changes the name.
    const ruleApplies =
      c.body.agents_allowed === null ||
      (c.body.agents_allowed === undefined && c.body.name !== undefined);
    const rule = ruleApplies ? `, ${ruleClause(finalName, c)}` : '';
    return c.tr('mcp_sentence_updateGroup', {
      group: groupRef(c),
      fields: pairsOf(c, Object.keys(c.body)),
      rule,
    });
  },
  deleteGroup: (c) => c.tr('mcp_sentence_deleteGroup', { group: groupRef(c) }),
  createGroupRule: (c) => {
    // The handler takes the plural list when it is a non-empty array, else the singular field.
    const useList = (/** @type {unknown} */ list) => Array.isArray(list) && list.length > 0;
    const srcKey = useList(c.body.source_groups) ? 'source_groups' : 'source_group';
    const impKey = useList(c.body.implied_groups) ? 'implied_groups' : 'implied_group';
    /** @type {unknown[]} */
    const sources = useList(c.body.source_groups)
      ? c.body.source_groups
      : [c.body.source_group].filter((v) => v !== undefined && v !== null);
    /** @type {unknown[]} */
    const implied = useList(c.body.implied_groups)
      ? c.body.implied_groups
      : [c.body.implied_group].filter((v) => v !== undefined && v !== null);
    const sentence = c.tr('mcp_sentence_createGroupRule', {
      sources: sources.map((g) => c.group(g)).join(', '),
      implied: implied.map((g) => c.group(g)).join(', '),
    });
    c.seen.add(srcKey);
    c.seen.add(impKey);
    // The other pair of fields is ignored by the handler; it is named, so nobody reads it as used.
    const ignored = ['source_group', 'source_groups', 'implied_group', 'implied_groups'].filter(
      (k) => k !== srcKey && k !== impKey && c.body[k] !== undefined,
    );
    return ignored.length > 0
      ? `${sentence}. ${c.tr('mcp_part_ignored', { fields: pairsOf(c, ignored) })}`
      : sentence;
  },
  deleteGroupRule: (c) => c.tr('mcp_sentence_deleteGroupRule', { id: str(c.params.ruleId) }),
  revokeInvitation: (c) =>
    c.tr('mcp_sentence_revokeInvitation', { id: str(c.params.invitationId) }),
  rotateKeys: (c) => c.tr('mcp_sentence_rotateKeys'),
  retireKey: (c) => c.tr('mcp_sentence_retireKey', { kid: str(c.params.kid) }),
  putClient: (c) =>
    c.tr('mcp_sentence_putClient', {
      client: c.raw(c.params.clientId),
      fields: pairsOf(c, Object.keys(c.body)),
    }),
  updateClient: (c) =>
    c.tr('mcp_sentence_updateClient', {
      client: c.raw(c.params.clientId),
      fields: pairsOf(c, Object.keys(c.body)),
    }),
  deleteClient: (c) => c.tr('mcp_sentence_deleteClient', { client: c.raw(c.params.clientId) }),
  rotateClientSecret: (c) => {
    const secret = c.body.client_secret !== undefined ? '' : c.tr('mcp_value_generated');
    const tokens =
      c.body.revoke_tokens === true
        ? c.tr('mcp_part_tokens_revoked')
        : c.tr('mcp_part_tokens_kept');
    const fields = pairsOf(c, Object.keys(c.body));
    return c.tr('mcp_sentence_rotateClientSecret', {
      client: c.raw(c.params.clientId),
      fields: [fields, secret, tokens].filter(Boolean).join(', '),
    });
  },
  adoptClient: (c) => c.tr('mcp_sentence_adoptClient', { client: c.raw(c.params.clientId) }),
  createService: (c) =>
    c.tr('mcp_sentence_createService', {
      service: c.raw(c.body.id),
      fields: pairsOf(c, Object.keys(c.body)),
    }),
  putService: (c) =>
    c.tr('mcp_sentence_putService', {
      service: c.raw(c.params.serviceId),
      fields: pairsOf(c, Object.keys(c.body)),
    }),
  updateService: (c) =>
    c.tr('mcp_sentence_updateService', {
      service: c.raw(c.params.serviceId),
      fields: pairsOf(c, Object.keys(c.body)),
    }),
  deleteService: (c) => c.tr('mcp_sentence_deleteService', { service: c.raw(c.params.serviceId) }),
};

/**
 * The views used when the caller gives none: open values, as they are.
 * @type {{ user: (v: unknown) => string, person: (n: unknown, m: unknown) => string, text: (v: unknown) => string, raw: (v: unknown) => string, group: (v: unknown) => string, groupName: (v: unknown) => string }}
 */
const OPEN_VIEWS = {
  user: (v) => str(v),
  person: (n, m) => personLabel(str(n), str(m)),
  text: (v) => str(v),
  raw: (v) => str(v),
  group: (v) => str(v),
  groupName: (v) => str(v),
};

/** @param {string} name @param {string} mail */
function personLabel(name, mail) {
  if (name && mail) return `${name} <${mail}>`;
  return mail || name;
}

/**
 * One sentence for one stored entry. An operation without a builder gets the fallback sentence,
 * which names only the operation's command; its body fields are still listed by the backstop.
 * @param {{ operationId: string, command?: string, params?: unknown, body?: unknown }} item
 * @param {{
 *   locale?: string,
 *   user?: (value: unknown) => string,
 *   person?: (name: unknown, mail: unknown) => string,
 *   text?: (value: unknown) => string,
 *   raw?: (value: unknown) => string,
 *   group?: (value: unknown) => string,
 *   groupName?: (value: unknown) => string,
 * }} [options]
 * @returns {string}
 */
export function describeEntry(item, options = {}) {
  const locale = /** @type {any} */ (options.locale ?? 'en');
  const tr = (/** @type {string} */ key, /** @type {Record<string, string>} */ vars = {}) =>
    t(locale, key, vars);
  const views = { ...OPEN_VIEWS, ...options };
  /** @type {Ctx} */
  const ctx = {
    params: isPlainObject(item.params) ? /** @type {any} */ (item.params) : {},
    body: isPlainObject(item.body) ? /** @type {any} */ (item.body) : {},
    command: str(item.command),
    operationId: item.operationId,
    seen: new Set(),
    user: views.user,
    person: views.person,
    text: views.text,
    raw: views.raw,
    group: views.group,
    groupName: views.groupName,
    tr,
    value: (key, value, depth) => valueText(key, value, ctx, depth),
    pairs: (keys) => pairsOf(ctx, keys),
  };
  const builder = SENTENCE_BUILDERS[item.operationId];
  let sentence = builder
    ? builder(ctx)
    : // The command is a fixed name from the API spec; a restricted view still hides any address in it.
      tr('mcp_sentence_fallback', { command: views.group(item.command ?? item.operationId) });
  // Backstop: every body field a template did not show is listed with its value.
  const missing = Object.keys(ctx.body).filter(
    (key) => ctx.body[key] !== undefined && !ctx.seen.has(key),
  );
  if (missing.length > 0)
    sentence = `${sentence}. ${tr('mcp_part_also', { fields: pairsOf(ctx, missing) })}`;
  return cleanText(sentence);
}

/**
 * How values show in restricted identity modes: a pseudo:/ref: reference the client may use is shown
 * as it is; anything that looks like an address or a user id is replaced by the fixed redacted value.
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
 * Free text in restricted modes (a display name, an address, a URI, any value a person may be named
 * by): only a pseudo:/ref: reference shows; everything else is the redacted value.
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
    if (typeof item.body?.user_id === 'string' && item.body.user_id) refs.add(item.body.user_id);
    if (Array.isArray(item.body?.members)) {
      for (const member of item.body.members) if (typeof member === 'string') refs.add(member);
    }
  }
  return [...refs];
}

/**
 * The group references a set of entries mention (ids and names), for the numeric ones to resolve.
 * @param {Array<{ params?: any, body?: any }>} items
 * @returns {string[]}
 */
function groupRefsOf(items) {
  /** @type {Set<string>} */
  const refs = new Set();
  /** @param {unknown} v */
  const add = (v) => {
    if (typeof v === 'string' || typeof v === 'number') refs.add(String(v));
  };
  for (const item of items) {
    add(item.params?.groupId);
    if (Array.isArray(item.body?.groups)) item.body.groups.forEach(add);
    if (Array.isArray(item.body?.source_groups)) item.body.source_groups.forEach(add);
    if (Array.isArray(item.body?.implied_groups)) item.body.implied_groups.forEach(add);
    add(item.body?.source_group);
    add(item.body?.implied_group);
  }
  return [...refs];
}

/**
 * Sentences for a list of stored entries, in the same order. Open mode shows each person as
 * `name <email>` and each numeric group id as the group's name (both looked up with `callApi`; a
 * reference that cannot be looked up shows as itself). Restricted modes show the caller's own
 * references (`representUser`) and nothing else that identifies a person.
 * @param {any[]} items
 * @param {{
 *   locale?: string,
 *   mode?: 'open' | 'pseudo_ref' | 'ref_only',
 *   callApi?: (op: any, args: { params: Record<string, unknown> }) => Promise<{ body: any }>,
 *   getUserOp?: any,
 *   getGroupOp?: any,
 *   representUser?: (value: string) => Promise<string>,
 * }} [options]
 * @returns {Promise<string[]>}
 */
export async function sentencesFor(items, options = {}) {
  const mode = options.mode ?? 'open';
  /** @type {Map<string, string>} */
  const users = new Map();
  for (const ref of userRefsOf(items)) users.set(ref, await labelFor(ref, mode, options));
  /** @type {Map<string, string>} */
  const groups = new Map();
  if (mode === 'open') {
    for (const ref of groupRefsOf(items)) {
      const name = await groupNameFor(ref, options);
      if (name !== null) groups.set(ref, name);
    }
  }
  const open = mode === 'open';
  const views = {
    groupName: (/** @type {unknown} */ value) => groups.get(str(value)) ?? str(value),
    user: (/** @type {unknown} */ value) => {
      const key = str(value);
      if (users.has(key)) return /** @type {string} */ (users.get(key));
      return open ? key : restrictedFreeText(key);
    },
    person: (/** @type {unknown} */ name, /** @type {unknown} */ mail) =>
      open ? personLabel(str(name), str(mail)) : REDACTED,
    text: open ? OPEN_VIEWS.text : restrictedFreeText,
    raw: open ? OPEN_VIEWS.raw : restrictedText,
    group: (/** @type {unknown} */ value) => {
      const key = str(value);
      if (groups.has(key))
        return /** @type {string} */ (open ? groups.get(key) : restrictedText(groups.get(key)));
      // A numeric id that did not resolve shows as an id, never as an unexplained number.
      if (/^\d+$/.test(key))
        return t(/** @type {any} */ (options.locale ?? 'en'), 'mcp_part_group_number', { id: key });
      return open ? key : restrictedText(key);
    },
  };
  return items.map((item) => describeEntry(item, { locale: options.locale, ...views }));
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
      const label = personLabel(str(res?.body?.display_name), str(res?.body?.email));
      return label || ref;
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

/**
 * The name of a group reference: a name is its own name; a numeric id is looked up (null if it is not
 * found, or if no lookup is possible).
 * @param {string} ref
 * @param {{ callApi?: any, getGroupOp?: any }} options
 * @returns {Promise<string | null>}
 */
async function groupNameFor(ref, options) {
  if (!/^\d+$/.test(ref)) return ref;
  if (!options.callApi || !options.getGroupOp) return null;
  try {
    const res = await options.callApi(options.getGroupOp, { params: { groupId: Number(ref) } });
    return typeof res?.body?.name === 'string' ? res.body.name : null;
  } catch {
    return null;
  }
}
