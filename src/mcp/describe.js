import { isGroupAllowedForAgents } from '../agentRules.js';
import { t } from '../i18n.js';

/**
 * Readable sentences for staged entries (docs/cli-mcp.md, "Readable sentences"). Every mutative
 * operation exposed to MCP has a builder here and a `mcp_sentence_<operationId>` message in every
 * locale (src/i18n.js); a test fails when one is missing.
 *
 * A sentence reads as prose: "Create group camp-2027, agents not allowed", "Update Anna Berg
 * <anna@example.org>: change email to anna.new@example.org". Booleans and common fields have their own
 * wording (see `fieldPhrase`); a field with no natural wording reads as "label: value". Free text
 * (names, descriptions, titles) is quoted, with quotes and backslashes escaped, so a value cannot
 * imitate another field. Secrets are never shown: they read "supplied by the requester".
 *
 * Every body field must be shown. `phrasesOf` marks each field it shows; any body field a template
 * did not show is listed after the sentence (the backstop in `describeEntry`), so a new body property
 * cannot be left out silently.
 *
 * The caller decides how people, groups, free text and ids show, through a "view":
 *   user(value)        -> a user reference
 *   person(name, mail) -> a person's name and address, as one label
 *   text(value)        -> a free-text value (a redirect URI, an address, a title)
 *   raw(value)         -> an enum, date or identifier of a client or service
 *   group(value)       -> a group name or numeric id
 *   groupName(value)   -> the name a group reference resolves to (for a name rule; not shown as such)
 *
 * Restricted identity modes (`restricted: true`) show only references, booleans and enums. Free-form
 * objects (metadata, endpoints) and free text are always the redacted value; a pseudo:/ref: value is
 * shown only in a user reference field, and in ref_only mode only a ref: value.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /@/;
const REFERENCE = /^(pseudo|ref):/;
const REDACTED = 'redacted';
/** Control and bidirectional-formatting characters: never shown in a sentence. */
const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
/** A display name that would read as part of the sentence unless quoted. */
const NAME_NEEDS_QUOTES = /[<>":,;]/;
const MAX_DEPTH = 4;
const COMMA = ', ';
const COLON = ': ';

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
/**
 * Secret fields, by their exact names, at any depth. Nothing else is masked: a free-form key such as
 * `token` (an endpoint URL) must show.
 */
const SECRET_KEY = /^(client_secret|secret|password|api_?key|private_key)$/i;
/** Free text: a value in quotes. */
const FREE_TEXT_KEYS = new Set(['description', 'title', 'phone_number']);
/** Booleans with their own wording: [true wording, false wording]. */
/** @type {Record<string, string[]>} */
const BOOL_PHRASES = {
  is_admin: ['mcp_bool_make_admin', 'mcp_bool_remove_admin'],
  first_party: ['mcp_bool_first_party', 'mcp_bool_not_first_party'],
  invitable: ['mcp_bool_invitable', 'mcp_bool_not_invitable'],
  allow_anonymous: ['mcp_bool_anonymous', 'mcp_bool_not_anonymous'],
  allow_agents: ['mcp_bool_agents_allowed', 'mcp_bool_agents_not_allowed'],
  agents_allowed: ['mcp_bool_agents_allowed', 'mcp_bool_agents_not_allowed'],
  always_include_groups: ['mcp_bool_always_groups', 'mcp_bool_not_always_groups'],
  backchannel_logout_session_required: [
    'mcp_bool_backchannel_session',
    'mcp_bool_backchannel_no_session',
  ],
  disabled: ['mcp_bool_disable', 'mcp_bool_enable'],
};
/** Label keys (src/i18n.js) for the fields that have no other wording. */
/** @type {Record<string, string>} */
const LABEL_KEYS = {
  description: 'mcp_label_description',
  title: 'mcp_label_title',
  phone_number: 'mcp_label_phone_number',
  account_type: 'mcp_label_account_type',
  redirect_uris: 'mcp_label_redirect_uris',
  post_logout_redirect_uris: 'mcp_label_post_logout_redirect_uris',
  grant_types: 'mcp_label_grant_types',
  response_types: 'mcp_label_response_types',
  token_endpoint_auth_method: 'mcp_label_token_endpoint_auth_method',
  id_token_signed_response_alg: 'mcp_label_id_token_signed_response_alg',
  backchannel_logout_uri: 'mcp_label_backchannel_logout_uri',
  endpoints: 'mcp_label_endpoints',
  metadata: 'mcp_label_metadata',
  environment: 'mcp_label_environment',
  type: 'mcp_label_type',
  client_secret: 'mcp_label_client_secret',
  jwks: 'mcp_label_jwks',
  source_group: 'mcp_label_source_group',
  source_groups: 'mcp_label_source_groups',
  implied_group: 'mcp_label_implied_group',
  implied_groups: 'mcp_label_implied_groups',
};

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
 * Free text in double quotes, with backslashes and quotes escaped. The redacted value stays bare.
 * @param {string} text
 */
export function quoteText(text) {
  if (text === REDACTED) return text;
  const clean = cleanText(text);
  return `"${clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * @typedef {{
 *   params: Record<string, any>,
 *   body: Record<string, any>,
 *   command: string,
 *   operationId: string,
 *   seen: Set<string>,
 *   restricted: boolean,
 *   stored: boolean | null | undefined,
 *   user: (value: unknown) => string,
 *   person: (name: unknown, mail: unknown) => string,
 *   subject: (value: unknown) => string,
 *   text: (value: unknown) => string,
 *   raw: (value: unknown) => string,
 *   group: (value: unknown) => string,
 *   groupName: (value: unknown) => string,
 *   tr: (key: string, vars?: Record<string, string>) => string,
 * }} Ctx
 */

/**
 * The label of a field: its own wording when it has one, else its name with underscores as spaces.
 * @param {Ctx} c
 * @param {string} key
 */
function labelOf(c, key) {
  const labelKey = LABEL_KEYS[key];
  return labelKey ? c.tr(labelKey) : key.replace(/_/g, ' ');
}

/**
 * A value of a field, as text (no phrase around it). Secrets read as "supplied by the requester";
 * nested objects list their keys with values, down to MAX_DEPTH; restricted modes never show one.
 * @param {string} key
 * @param {unknown} value
 * @param {Ctx} c
 * @param {number} depth
 * @returns {string}
 */
function valueText(key, value, c, depth = 0) {
  if (value === undefined || value === null) return c.tr('mcp_value_none');
  if (SECRET_KEY.test(key) && typeof value === 'string') return c.tr('mcp_value_secret');
  if (Array.isArray(value)) {
    if (value.length === 0) return c.tr('mcp_value_none');
    return value.map((v) => valueText(key, v, c, depth + 1)).join(COMMA);
  }
  if (isPlainObject(value)) {
    if (c.restricted) return REDACTED;
    if (depth >= MAX_DEPTH) return c.tr('mcp_phrase_nested');
    const inner = Object.entries(/** @type {Record<string, unknown>} */ (value))
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${valueText(k, v, c, depth + 1)}`);
    return inner.length > 0 ? `{${inner.join(COMMA)}}` : c.tr('mcp_value_none');
  }
  if (GROUP_KEYS.has(key)) return c.group(value);
  if (USER_KEYS.has(key)) return c.user(value);
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (RAW_KEYS.has(key)) return c.raw(value);
  return c.text(value);
}

/**
 * A list of group or user references as a phrase ("in groups a, b" / "in no groups").
 * @param {Ctx} c
 * @param {unknown} value
 * @param {string} withKey
 * @param {string} noneKey
 * @param {(v: unknown) => string} view
 */
function listPhrase(c, value, withKey, noneKey, view) {
  const items = Array.isArray(value) ? value : [];
  if (items.length === 0) return c.tr(noneKey);
  return c.tr(withKey, { list: items.map((v) => view(v)).join(COMMA) });
}

/**
 * One top-level body field as a phrase. Null when the field is absent. The wording is per field:
 * booleans and enums in words, free text quoted, everything else "label: value".
 * @param {string} key
 * @param {unknown} value
 * @param {Ctx} c
 * @returns {string | null}
 */
export function fieldPhrase(key, value, c) {
  if (value === undefined) return null;
  // The key set of a client is named once, as its own wording; a nested jwks is an ordinary value.
  if (key === 'jwks') return c.tr('mcp_phrase_jwks');
  if (SECRET_KEY.test(key) && typeof value === 'string') {
    return c.tr('mcp_phrase_secret', { label: labelOf(c, key) });
  }
  if (value === null)
    return c.tr('mcp_phrase_pair', { label: labelOf(c, key), value: c.tr('mcp_value_none') });
  if (key === 'email') return c.tr('mcp_phrase_email', { value: c.text(value) });
  if (key === 'display_name' || key === 'name') {
    return c.tr('mcp_phrase_name', { value: quoteText(c.text(value)) });
  }
  if (key === 'status') {
    if (value === 'disabled') return c.tr('mcp_bool_disable');
    if (value === 'active') return c.tr('mcp_bool_enable');
    return c.tr('mcp_phrase_status', { value: c.raw(value) });
  }
  if (key === 'groups')
    return listPhrase(c, value, 'mcp_part_in_groups', 'mcp_part_no_groups', c.group);
  if (key === 'members') {
    return listPhrase(c, value, 'mcp_part_with_members', 'mcp_part_no_members', c.user);
  }
  if (key === 'expires_in_days') return c.tr('mcp_part_expires', { days: str(value) });
  if (key === 'activates_at') return c.tr('mcp_phrase_activates', { value: c.raw(value) });
  if (key === 'disables_at') return c.tr('mcp_phrase_disables', { value: c.raw(value) });
  if (typeof value === 'boolean' && BOOL_PHRASES[key]) {
    return c.tr(BOOL_PHRASES[key][value ? 0 : 1]);
  }
  if (typeof value === 'boolean') {
    return c.tr('mcp_phrase_flag', {
      label: labelOf(c, key),
      state: c.tr(value ? 'mcp_state_on' : 'mcp_state_off'),
    });
  }
  if (FREE_TEXT_KEYS.has(key)) {
    return c.tr('mcp_phrase_change', { label: labelOf(c, key), value: quoteText(c.text(value)) });
  }
  if (key === 'account_type') {
    return c.tr('mcp_phrase_change', { label: labelOf(c, key), value: c.raw(value) });
  }
  return c.tr('mcp_phrase_pair', { label: labelOf(c, key), value: valueText(key, value, c) });
}

/**
 * Phrases for the named body fields that are present; each one counts as shown.
 * @param {Ctx} c
 * @param {string[]} keys
 * @returns {string[]}
 */
function phrasesOf(c, keys) {
  /** @type {string[]} */
  const out = [];
  for (const key of keys) {
    if (c.body[key] === undefined) continue;
    c.seen.add(key);
    const phrase = fieldPhrase(key, c.body[key], c);
    if (phrase) out.push(phrase);
  }
  return out;
}

/**
 * The body keys not named in `skip`.
 * @param {Ctx} c
 * @param {string[]} skip
 */
const restOf = (c, skip) => Object.keys(c.body).filter((key) => !skip.includes(key));

/**
 * The separator and the phrases after the subject, or '' when there are none.
 * @param {string[]} parts
 * @param {string} separator
 */
const tailOf = (parts, separator) => (parts.length > 0 ? separator + parts.join(COMMA) : '');

/**
 * The agents wording of a group. `value` true or false is the flag; null or missing is the name
 * rule. `explicit` says whether the request itself gave the flag (else it is stored or by the rule).
 * @param {Ctx} c
 * @param {boolean | null} value
 * @param {string} name the name the group has (the rule is about this name)
 * @param {boolean} explicit
 */
function agentsWording(c, value, name, explicit) {
  if (value === true) return c.tr(explicit ? 'mcp_bool_agents_allowed' : 'mcp_part_stored_allows');
  if (value === false) {
    return c.tr(explicit ? 'mcp_bool_agents_not_allowed' : 'mcp_part_stored_refuses');
  }
  return c.tr(
    isGroupAllowedForAgents(name, null) ? 'mcp_part_rule_allows' : 'mcp_part_rule_refuses',
  );
}

/** @param {Ctx} c */
const groupRef = (c) => c.group(c.params.groupId);

/** @type {Record<string, (c: Ctx) => string>} */
export const SENTENCE_BUILDERS = {
  createUser: (c) => {
    // The name and address are in the subject, so they count as shown. In a restricted mode the
    // person is shown by the reference the entry was staged with (`self`, `pseudo:`, `ref:`), and
    // the reference is not repeated among the other fields.
    const shownRef = (/** @type {unknown} */ v) =>
      typeof v === 'string' && (v === 'self' || REFERENCE.test(v)) ? v : null;
    // A person without an account is named by an unlinked subject (`subject:<id>`), never by its id.
    const subjectValue = [c.body.email, c.body.ref].find(
      (/** @type {unknown} */ v) => typeof v === 'string' && v.startsWith('subject:'),
    );
    const who = c.restricted
      ? (shownRef(c.body.email) ?? shownRef(c.body.ref) ?? REDACTED)
      : subjectValue !== undefined
        ? c.subject(subjectValue)
        : c.person(c.body.display_name, c.body.email) || c.tr('mcp_part_a_user');
    c.seen.add('display_name');
    c.seen.add('email');
    const skipped =
      c.restricted || subjectValue !== undefined
        ? ['display_name', 'email', 'ref']
        : ['display_name', 'email'];
    if (c.restricted || subjectValue !== undefined) c.seen.add('ref');
    return c.tr('mcp_sentence_createUser', {
      who,
      tail: tailOf(phrasesOf(c, restOf(c, skipped)), COMMA),
    });
  },
  updateUser: (c) =>
    c.tr('mcp_sentence_updateUser', {
      user: c.user(c.params.userId),
      tail: tailOf(phrasesOf(c, Object.keys(c.body)), COLON),
    }),
  deleteUser: (c) => c.tr('mcp_sentence_deleteUser', { user: c.user(c.params.userId) }),
  createInvitation: (c) => {
    const groups = Array.isArray(c.body.groupIds) ? c.body.groupIds : [];
    c.seen.add('groupIds');
    c.seen.add('maxUses');
    c.seen.add('days');
    c.seen.add('purpose');
    return c.tr('mcp_sentence_createInvitation', {
      groups: groups.map((g) => c.group(g)).join(COMMA),
      uses: String(c.body.maxUses),
      days: String(c.body.days),
      purpose: quoteText(String(c.body.purpose ?? '')),
    });
  },
  revokeUserSessions: (c) =>
    c.tr('mcp_sentence_revokeUserSessions', { user: c.user(c.params.userId) }),
  grantMembership: (c) =>
    c.tr('mcp_sentence_grantMembership', { user: c.user(c.params.userId), group: groupRef(c) }),
  revokeMembership: (c) =>
    c.tr('mcp_sentence_revokeMembership', { user: c.user(c.params.userId), group: groupRef(c) }),
  createGroup: (c) => {
    const name = str(c.body.name);
    c.seen.add('name');
    c.seen.add('agents_allowed');
    // No flag: the group is stored refusing agents (the default). An explicit null is the name rule.
    const agents =
      c.body.agents_allowed === undefined
        ? c.tr('mcp_bool_agents_not_allowed')
        : agentsWording(
            c,
            c.body.agents_allowed === true || c.body.agents_allowed === false
              ? c.body.agents_allowed
              : null,
            name,
            true,
          );
    return c.tr('mcp_sentence_createGroup', {
      group: c.group(name),
      tail: tailOf([agents, ...phrasesOf(c, restOf(c, ['name', 'agents_allowed']))], COMMA),
    });
  },
  updateGroup: (c) => {
    // The name the group has after the change; a numeric id resolves to the group's name first.
    const finalName = c.body.name !== undefined ? str(c.body.name) : c.groupName(c.params.groupId);
    /** @type {string[]} */
    const parts = [];
    if (c.body.name !== undefined) {
      c.seen.add('name');
      parts.push(c.tr('mcp_part_rename', { value: c.group(c.body.name) }));
    }
    // The flag the request gives; else, when a rename leaves it out, the flag stored for the group
    // (nothing is said when the group could not be read). null is the name rule.
    c.seen.add('agents_allowed');
    const explicit = c.body.agents_allowed !== undefined;
    const value = explicit
      ? c.body.agents_allowed
      : c.body.name !== undefined
        ? c.stored
        : undefined;
    if (value !== undefined) {
      parts.push(
        agentsWording(c, value === true || value === false ? value : null, finalName, explicit),
      );
    }
    return c.tr('mcp_sentence_updateGroup', {
      group: groupRef(c),
      tail: tailOf([...parts, ...phrasesOf(c, restOf(c, ['name', 'agents_allowed']))], COLON),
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
      sources: sources.map((g) => c.group(g)).join(COMMA),
      implied: implied.map((g) => c.group(g)).join(COMMA),
    });
    c.seen.add(srcKey);
    c.seen.add(impKey);
    // The other pair of fields is ignored by the handler; it is named, so nobody reads it as used.
    const ignored = ['source_group', 'source_groups', 'implied_group', 'implied_groups'].filter(
      (k) => k !== srcKey && k !== impKey && c.body[k] !== undefined,
    );
    if (ignored.length === 0) return sentence;
    const parts = ignored.map((k) => {
      c.seen.add(k);
      return fieldPhrase(k, c.body[k], c) ?? '';
    });
    return `${sentence}. ${c.tr('mcp_part_ignored', { fields: parts.join(COMMA) })}`;
  },
  deleteGroupRule: (c) => c.tr('mcp_sentence_deleteGroupRule', { id: str(c.params.ruleId) }),
  revokeInvitation: (c) =>
    c.tr('mcp_sentence_revokeInvitation', { id: str(c.params.invitationId) }),
  rotateKeys: (c) => c.tr('mcp_sentence_rotateKeys'),
  retireKey: (c) => c.tr('mcp_sentence_retireKey', { kid: str(c.params.kid) }),
  putClient: (c) =>
    c.tr('mcp_sentence_putClient', {
      client: c.raw(c.params.clientId),
      tail: tailOf(phrasesOf(c, Object.keys(c.body)), COMMA),
    }),
  updateClient: (c) =>
    c.tr('mcp_sentence_updateClient', {
      client: c.raw(c.params.clientId),
      tail: tailOf(phrasesOf(c, Object.keys(c.body)), COLON),
    }),
  deleteClient: (c) => c.tr('mcp_sentence_deleteClient', { client: c.raw(c.params.clientId) }),
  rotateClientSecret: (c) => {
    // A given secret is named (never shown); else the API generates one. Tokens say what happens.
    c.seen.add('client_secret');
    c.seen.add('revoke_tokens');
    const secret =
      c.body.client_secret !== undefined
        ? fieldPhrase('client_secret', c.body.client_secret, c)
        : c.tr('mcp_value_generated');
    const tokens =
      c.body.revoke_tokens === true
        ? c.tr('mcp_part_tokens_revoked')
        : c.tr('mcp_part_tokens_kept');
    const parts = [
      secret ?? '',
      tokens,
      ...phrasesOf(c, restOf(c, ['client_secret', 'revoke_tokens'])),
    ];
    return c.tr('mcp_sentence_rotateClientSecret', {
      client: c.raw(c.params.clientId),
      tail: tailOf(parts, COMMA),
    });
  },
  adoptClient: (c) => c.tr('mcp_sentence_adoptClient', { client: c.raw(c.params.clientId) }),
  createService: (c) => {
    // The service id is in the body and in the subject.
    c.seen.add('id');
    return c.tr('mcp_sentence_createService', {
      service: c.raw(c.body.id),
      tail: tailOf(phrasesOf(c, restOf(c, ['id'])), COMMA),
    });
  },
  putService: (c) =>
    c.tr('mcp_sentence_putService', {
      service: c.raw(c.params.serviceId),
      tail: tailOf(phrasesOf(c, Object.keys(c.body)), COMMA),
    }),
  updateService: (c) =>
    c.tr('mcp_sentence_updateService', {
      service: c.raw(c.params.serviceId),
      tail: tailOf(phrasesOf(c, Object.keys(c.body)), COLON),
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

/**
 * A person as "Name <address>". A name with characters that would read as part of the sentence is
 * quoted.
 * @param {string} name
 * @param {string} mail
 */
function personLabel(name, mail) {
  const shown = name && NAME_NEEDS_QUOTES.test(name) ? quoteText(name) : name;
  if (shown && mail) return `${shown} <${mail}>`;
  return mail || shown;
}

/**
 * One sentence for one stored entry. An operation without a builder gets the fallback sentence,
 * which names only the operation's command; its body fields are still listed by the backstop.
 * @param {{ operationId: string, command?: string, params?: unknown, body?: unknown }} item
 * @param {{
 *   locale?: string,
 *   restricted?: boolean,
 *   stored?: boolean | null,
 *   user?: (value: unknown) => string,
 *   person?: (name: unknown, mail: unknown) => string,
 *   text?: (value: unknown) => string,
 *   raw?: (value: unknown) => string,
 *   group?: (value: unknown) => string,
 *   groupName?: (value: unknown) => string,
 *   subject?: (value: unknown) => string,
 * }} [options] `stored` is the agents flag the group has now (true, false, null = the name rule),
 *   or undefined when it is not known; it is used only by updateGroup for a rename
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
    restricted: options.restricted === true,
    stored: options.stored,
    user: views.user,
    person: views.person,
    subject: views.subject ?? (() => tr('mcp_part_person_without_account')),
    text: views.text,
    raw: views.raw,
    group: views.group,
    groupName: views.groupName,
    tr,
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
  if (missing.length > 0) {
    sentence = `${sentence}. ${tr('mcp_part_also', { fields: phrasesOf(ctx, missing).join(COMMA) })}`;
  }
  return cleanText(sentence);
}

/**
 * How a value shows in a restricted identity mode, where it is not a free text: a UUID or an address
 * is replaced by the redacted value, and so is a pseudo:/ref: reference (only a user reference may
 * show one: see `restrictedUserRef`).
 * @param {unknown} value
 * @returns {string}
 */
export function restrictedText(value) {
  const text = str(value);
  if (UUID.test(text) || EMAIL.test(text) || REFERENCE.test(text)) return REDACTED;
  return text;
}

/**
 * Free text in restricted modes (a display name, an address, a URI, a description): always the
 * redacted value.
 * @param {unknown} value
 * @returns {string}
 */
export function restrictedFreeText(value) {
  void value;
  return REDACTED;
}

/**
 * A user reference in a restricted mode: `self` and a pseudo:/ref: reference show as they are, except
 * that in ref_only mode a pseudo: value never shows. Anything else is the redacted value.
 * @param {unknown} value
 * @param {'open' | 'pseudo_ref' | 'ref_only'} mode
 * @returns {string}
 */
export function restrictedUserRef(value, mode) {
  const text = str(value);
  if (text === 'self') return text;
  if (!REFERENCE.test(text)) return REDACTED;
  if (mode === 'ref_only' && text.startsWith('pseudo:')) return REDACTED;
  return text;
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
 * Sentences for a list of entries, in the same order. Open mode shows each person as `name <email>`
 * and each numeric group id as the group's name (both looked up with `callApi`; a reference that
 * cannot be looked up shows as itself). Restricted modes make no lookups: the items are the views
 * of src/mcp/server.js (`restrictedView`), whose references already show as `self`, `pseudo:`,
 * `ref:` or `redacted`.
 *
 * The lookups are reads for describing only: they are marked internal, so they are not audited.
 * @param {any[]} items
 * @param {{
 *   locale?: string,
 *   mode?: 'open' | 'pseudo_ref' | 'ref_only',
 *   callApi?: (op: any, args: { params: Record<string, unknown>, internal?: boolean }) => Promise<{ body: any }>,
 *   getUserOp?: any,
 *   getGroupOp?: any,
 *   subjects?: Map<string, string>,
 * }} [options] `subjects`: the text of each `subject:<id>` value (open mode); else the translated text
 * @returns {Promise<string[]>}
 */
export async function sentencesFor(items, options = {}) {
  const mode = options.mode ?? 'open';
  const open = mode === 'open';
  /** @type {Map<string, string>} */
  const users = new Map();
  for (const ref of userRefsOf(items)) users.set(ref, await labelFor(ref, mode, options));
  /** @type {Map<string, string>} */
  const groups = new Map();
  if (open) {
    for (const ref of groupRefsOf(items)) {
      const name = await groupNameFor(ref, options);
      if (name !== null) groups.set(ref, name);
    }
  }
  const views = {
    restricted: !open,
    // An unlinked person: the label the caller's subjects map gives, else the translated text.
    subject: (/** @type {unknown} */ value) => {
      const key = str(value);
      if (!open) return REDACTED;
      return (
        options.subjects?.get(key) ??
        t(/** @type {any} */ (options.locale ?? 'en'), 'mcp_part_person_without_account')
      );
    },
    groupName: (/** @type {unknown} */ value) => groups.get(str(value)) ?? str(value),
    user: (/** @type {unknown} */ value) => {
      const key = str(value);
      if (users.has(key)) return /** @type {string} */ (users.get(key));
      return open ? key : restrictedUserRef(key, mode);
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
  const stored = open ? await storedAgentsFor(items, options) : new Map();
  return items.map((item, i) =>
    describeEntry(item, { locale: options.locale, ...views, stored: stored.get(i) }),
  );
}

/**
 * The flag a createGroup entry stores: its own value, or false when it gives none (the default).
 * @param {any} body
 * @returns {boolean | null}
 */
export function storedFlagOfCreate(body) {
  return body?.agents_allowed === undefined ? false : body.agents_allowed;
}

/**
 * The agents flag each group rename's group has now, by entry index: only for an updateGroup that
 * renames without giving agents_allowed. A group that cannot be read has no entry (nothing is said).
 * The list is followed from its start: a group an earlier entry creates has the flag that entry
 * stores (false when it gives none), an earlier updateGroup that gives agents_allowed (null
 * included) sets the flag of its group, and a rename or a later entry carries it on. A group is
 * the same whether the list addresses it by name or by numeric id: both resolve to the live name.
 * @param {any[]} items
 * @param {{ callApi?: any, getGroupOp?: any }} options
 * @returns {Promise<Map<number, boolean | null>>}
 */
async function storedAgentsFor(items, options) {
  /** @type {Map<number, boolean | null>} */
  const out = new Map();
  /** The flag of each group by its name, as the list leaves it (a group not read has no entry). @type {Map<string, boolean | null>} */
  const flags = new Map();
  /** A ref (a name or a numeric id) of a live group to the name that group has now. @type {Map<string, string>} */
  const names = new Map();

  /** One read of a live group: its name, id and flag, or null when it is not read. */
  /** @param {string} ref */
  const live = async (ref) => {
    if (!options.callApi || !options.getGroupOp) return null;
    try {
      const res = await options.callApi(options.getGroupOp, {
        params: { groupId: /^\d+$/.test(ref) ? Number(ref) : ref },
        internal: true,
      });
      const body = res?.body ?? {};
      if (typeof body.name !== 'string') return null;
      return { id: body.id, name: body.name, flag: body.agents_allowed };
    } catch {
      return null;
    }
  };

  /**
   * The name a ref names now. A group the list created or renamed is known; a live group is read
   * once, and that read also records its numeric id and flag.
   * @param {string} ref
   */
  const nameOf = async (ref) => {
    if (names.has(ref)) return /** @type {string} */ (names.get(ref));
    if (flags.has(ref)) return ref;
    const found = await live(ref);
    if (!found) return ref;
    names.set(ref, found.name);
    if (found.id !== undefined) names.set(String(found.id), found.name);
    const flag = found.flag;
    if (!flags.has(found.name) && (flag === true || flag === false || flag === null))
      flags.set(found.name, flag);
    return found.name;
  };

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const body = item.body ?? {};
    const ref = String(item.params?.groupId ?? '');
    if (item.operationId === 'createGroup' && typeof body.name === 'string') {
      names.delete(body.name);
      flags.set(body.name, storedFlagOfCreate(body));
      continue;
    }
    if (item.operationId === 'deleteGroup') {
      const name = await nameOf(ref);
      flags.delete(name);
      names.delete(ref);
      for (const [r, n] of names) if (n === name) names.delete(r);
      continue;
    }
    if (item.operationId !== 'updateGroup') continue;
    const name = await nameOf(ref);
    const explicit = body.agents_allowed !== undefined;
    if (explicit) flags.set(name, body.agents_allowed);
    if (body.name === undefined) continue;
    if (!explicit && flags.has(name)) out.set(i, /** @type {boolean | null} */ (flags.get(name)));
    // The rename: the flag, and every ref to this group, follow the new name.
    const next = String(body.name);
    if (next === name) continue;
    const flag = flags.get(name);
    flags.delete(name);
    if (flag !== undefined) flags.set(next, flag);
    names.delete(name);
    for (const [r, n] of names) if (n === name) names.set(r, next);
  }
  return out;
}

/**
 * @param {string} ref
 * @param {'open' | 'pseudo_ref' | 'ref_only'} mode
 * @param {{ callApi?: any, getUserOp?: any }} options
 */
async function labelFor(ref, mode, options) {
  if (mode === 'open') {
    if (!options.callApi || !options.getUserOp) return ref;
    try {
      const res = await options.callApi(options.getUserOp, {
        params: { userId: ref },
        internal: true,
      });
      const label = personLabel(str(res?.body?.display_name), str(res?.body?.email));
      return label || ref;
    } catch {
      return ref;
    }
  }
  // Restricted: the view already holds the form each person is shown as (src/mcp/server.js).
  return restrictedUserRef(ref, mode);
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
    const res = await options.callApi(options.getGroupOp, {
      params: { groupId: Number(ref) },
      internal: true,
    });
    return typeof res?.body?.name === 'string' ? res.body.name : null;
  } catch {
    return null;
  }
}
