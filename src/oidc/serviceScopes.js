/**
 * Service scopes: scopes that exist only for service clients using the client credentials grant.
 *
 * They are known to the provider (so a client's `scope` metadata can list them) but they are never
 * placed in a token issued to a person: `getResourceServerInfo` offers them to a resource server
 * only while the request is a `client_credentials` token request, and `GET /auth` strips them.
 *
 * The scopes come from a registry of **families**. A family is a capability prefix (`stt`, `print`,
 * `notify`, ...) with a list of actions and, optionally, instances (a printer, a feed, a stream):
 *
 *   action scope     <family>:<action>              stt:use, relay:captions:write
 *   instance scope   <family>:<action>:<instance>   print:submit:hall
 *   wildcard scope   <family>:<action>:*            print:submit:*  (every instance of that family)
 *
 * A family has instance scopes only when it declares `instances` (an empty list still allows the
 * wildcard). The bare action scope (`print:submit`) is its own scope; whether a resource server
 * treats it as "all instances" is the resource server's rule (see `scopeAllows`). Nothing is
 * parsed out of strings: the registry lists every valid scope, so the provider's `scopes` list and
 * the client validation can enumerate them.
 *
 * Built-in families are below. A deployment adds instances (printer ids) or new families with the
 * `SERVICE_SCOPES` setting (JSON, see `parseServiceScopesConfig`) without a Tunnus release.
 */

/**
 * @typedef {object} ScopeFamily
 * @property {string[]} actions
 * @property {string[]} [instances] present (even empty) = instance and wildcard scopes exist
 */

/** @type {Readonly<Record<string, ScopeFamily>>} */
export const BUILTIN_FAMILIES = Object.freeze({
  stt: { actions: ['use', 'read', 'admin'] },
  // Relay-facing fleet capability (consumer facing, Sissi flash check and similar).
  media: { actions: ['flash', 'probe', 'read', 'admin', 'jobs'], instances: [] },
  // fffleet's own roles (orchestrator, workers, metrics).
  fleet: { actions: ['submit', 'work', 'dispatch', 'admin', 'metrics'] },
  // `print:admin` is reserved and deliberately not listed.
  print: { actions: ['submit', 'generate', 'read'], instances: [] },
  notify: { actions: ['send', 'read'] },
  // Apps reading their own received mail from a mail service.
  mail: { actions: ['read'] },
  // Pi to VPS calls.
  relay: { actions: ['lifecycle', 'captions:write'], instances: [] },
  events: { actions: ['read'] },
  // Batches of user subjects: `lookup` answers whether each exists and is active (no personal data),
  // `name` answers the display name.
  subject: { actions: ['lookup', 'name'] },
  publish: { actions: ['read', 'write'], instances: [] },
  // Staff profile cards and group members for owner pickers (see src/web/directory.js). Only
  // clients that list `directory:read` in their scope metadata may call it.
  directory: { actions: ['read'] },
});

/** Families that can never be service scopes: OIDC scopes and people's rights. */
export const RESERVED_FAMILIES = Object.freeze([
  'openid',
  'offline_access',
  'email',
  'profile',
  'groups',
  'mcp',
  'canva',
  'sissi',
  'picontrol',
  'sound',
  'pa',
]);

const FAMILY_RE = /^[a-z][a-z0-9-]{0,31}$/;
const ACTION_RE = /^[a-z][a-z0-9-]{0,31}(:[a-z][a-z0-9-]{0,31})*$/;
const INSTANCE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * Validate and merge a deployment's additions over the built-in families.
 * Accepts `{ families: { name: { actions?, instances? } } }`. For a built-in family, `actions` are
 * added to the built-in ones and `instances` replace them; a new family needs `actions`.
 * Throws an Error with a readable message on anything invalid.
 * @param {unknown} extra
 * @returns {Record<string, ScopeFamily>}
 */
export function mergeFamilies(extra) {
  /** @type {Record<string, ScopeFamily>} */
  const out = {};
  for (const [name, fam] of Object.entries(BUILTIN_FAMILIES)) {
    out[name] = {
      actions: [...fam.actions],
      ...(fam.instances ? { instances: [...fam.instances] } : {}),
    };
  }
  if (extra === undefined || extra === null) return out;
  const families = /** @type {any} */ (extra)?.families;
  if (typeof families !== 'object' || families === null || Array.isArray(families)) {
    throw new Error(
      'SERVICE_SCOPES must be {"families": {"<name>": {"actions": [...], "instances": [...]}}}',
    );
  }
  for (const [name, spec] of Object.entries(families)) {
    if (!FAMILY_RE.test(name))
      throw new Error(`service scope family "${name}" is not a valid name`);
    if (RESERVED_FAMILIES.includes(name)) {
      throw new Error(`"${name}" cannot be a service scope family (reserved)`);
    }
    if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
      throw new Error(`service scope family "${name}" must be an object`);
    }
    const { actions, instances } = /** @type {any} */ (spec);
    const known = out[name];
    if (actions !== undefined) {
      if (
        !Array.isArray(actions) ||
        !actions.every((a) => typeof a === 'string' && ACTION_RE.test(a))
      ) {
        throw new Error(`service scope family "${name}": actions must be lowercase names`);
      }
    } else if (!known) {
      throw new Error(`service scope family "${name}" needs "actions"`);
    }
    if (instances !== undefined) {
      if (
        !Array.isArray(instances) ||
        !instances.every((i) => typeof i === 'string' && INSTANCE_RE.test(i))
      ) {
        throw new Error(
          `service scope family "${name}": instances must be lowercase slugs (letters, digits, "-", max 32)`,
        );
      }
    }
    out[name] = {
      actions: [...new Set([...(known?.actions ?? []), ...(actions ?? [])])],
      ...(instances !== undefined
        ? { instances: [...new Set(instances)] }
        : known?.instances
          ? { instances: known.instances }
          : {}),
    };
  }
  return out;
}

/**
 * Parse the `SERVICE_SCOPES` environment value (a JSON string; empty or unset = built-ins only).
 * @param {string | undefined} raw
 * @returns {Record<string, ScopeFamily>}
 */
export function parseServiceScopesConfig(raw) {
  if (!raw || !raw.trim()) return mergeFamilies(undefined);
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('SERVICE_SCOPES is not valid JSON');
  }
  return mergeFamilies(parsed);
}

/**
 * Every scope string a set of families defines.
 * @param {Record<string, ScopeFamily>} families
 * @returns {string[]}
 */
export function expandFamilies(families) {
  /** @type {string[]} */
  const out = [];
  for (const [name, fam] of Object.entries(families)) {
    for (const action of fam.actions) {
      out.push(`${name}:${action}`);
      if (fam.instances) {
        out.push(`${name}:${action}:*`);
        for (const inst of fam.instances) out.push(`${name}:${action}:${inst}`);
      }
    }
  }
  return out;
}

/** @type {{ families: Record<string, ScopeFamily>, scopes: string[], set: Set<string> }} */
let registry = buildRegistry(mergeFamilies(undefined));

/** @param {Record<string, ScopeFamily>} families */
function buildRegistry(families) {
  const scopes = expandFamilies(families);
  return { families, scopes, set: new Set(scopes) };
}

/**
 * Replace the active registry (called once at start-up with `config.serviceScopes`; tests reset it
 * with no argument).
 * @param {Record<string, ScopeFamily>} [families] defaults to the built-ins
 */
export function configureServiceScopes(families) {
  registry = buildRegistry(families ?? mergeFamilies(undefined));
}

/**
 * Every service scope of the active registry.
 * @returns {string[]}
 */
export function serviceScopeList() {
  return [...registry.scopes];
}

/**
 * The active families, for docs and the admin API.
 * @returns {Record<string, ScopeFamily>}
 */
export function serviceScopeFamilies() {
  return structuredClone(registry.families);
}

/**
 * True when `scope` is a service scope.
 * @param {string} scope
 * @returns {boolean}
 */
export function isServiceScope(scope) {
  return registry.set.has(scope);
}

/**
 * True when `scope` starts with the name of a service family (`print:anything`). Used to keep such
 * scopes out of a person's sign-in even when the exact scope is not registered.
 * @param {string} scope
 * @returns {boolean}
 */
export function isInServiceFamily(scope) {
  const i = scope.indexOf(':');
  return i > 0 && Object.hasOwn(registry.families, scope.slice(0, i));
}

/**
 * Split a space-separated scope string into unique non-empty values.
 * @param {unknown} scope
 * @returns {string[]}
 */
export function splitScope(scope) {
  if (typeof scope !== 'string') return [];
  return [...new Set(scope.split(/\s+/).filter(Boolean))];
}

/**
 * The service scopes a client may use: the entries of its `scope` metadata that are service scopes.
 * @param {{ scope?: unknown } | undefined | null} client
 * @returns {string[]}
 */
export function serviceScopesOf(client) {
  return splitScope(client?.scope).filter(isServiceScope);
}

/**
 * True when a client may only use the client credentials grant.
 * @param {{ grant_types?: unknown } | undefined | null} client
 * @returns {boolean}
 */
export function isServiceOnlyClient(client) {
  const types = client?.grant_types;
  return Array.isArray(types) && types.length > 0 && types.every((t) => t === 'client_credentials');
}
