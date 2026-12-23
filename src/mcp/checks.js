import { createSpecValidators } from '../admin/validate.js';
import { listOperations } from '../admin/spec.js';
import { hasPrivilegedPart } from '../agentRules.js';
import { clientOperations } from '../client/operations.js';

/**
 * Checks run before an entry is staged, and again before a web run (docs/cli-mcp.md, "Checks").
 *
 * An entry is checked against the live API (GET operations only) plus the effects of the entries
 * before it in the same list: a group created by entry 2 exists for entry 3, a group deleted by
 * entry 2 does not. An entry whose check fails has no effect on the entries after it.
 *
 * Reasons never contain a user id, an address or a name of a person. Group names, client and service
 * ids, key ids and entry numbers may appear.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REFERENCE = /^(pseudo|ref):/;
const MAX_PAGES = 20;

/**
 * @typedef {{ operationId: string, command?: string, params?: any, body?: any, id: string }} Entry
 * @typedef {{
 *   ok: boolean,
 *   reasons: string[],
 *   dependsOn: number[],
 * }} EntryCheck
 * @typedef {(op: any, args: { params: Record<string, unknown> }) => Promise<{ status: number, body: any }>} CallApi
 */

export class CheckUnavailable extends Error {
  constructor() {
    super('The API could not be checked. Try again.');
    this.name = 'CheckUnavailable';
  }
}

/** @type {WeakMap<object, { validators: any, opsById: Map<string, any> }>} */
const compiledBySpec = new WeakMap();

/** @param {any} spec */
function compiled(spec) {
  let found = compiledBySpec.get(spec);
  if (!found) {
    const operations = listOperations(spec);
    found = {
      validators: createSpecValidators(spec, operations),
      opsById: new Map(clientOperations(spec).map((o) => [o.operationId, o])),
    };
    compiledBySpec.set(spec, found);
  }
  return found;
}

/**
 * Check a list of entries in order. `items` may be the whole list or a selection of it.
 * @param {Entry[]} items
 * @param {{
 *   spec: any,
 *   callApi: CallApi,
 * }} options
 * @returns {Promise<EntryCheck[]>}
 */
export async function checkEntries(items, { spec, callApi }) {
  const { validators, opsById } = compiled(spec);
  /** @type {Map<string, Promise<any>>} */
  const reads = new Map();
  /**
   * A GET through the API, memoised for this run. A 404 is `null`; any other failure is unavailable.
   * @param {string} operationId
   * @param {Record<string, unknown>} params
   * @returns {Promise<any>}
   */
  const read = (operationId, params) => {
    const key = `${operationId}:${JSON.stringify(params)}`;
    let pending = reads.get(key);
    if (!pending) {
      const op = opsById.get(operationId);
      pending = (async () => {
        try {
          const res = await callApi(op, { params });
          return res.body;
        } catch (err) {
          // Not found, or a name or id the API cannot even hold, is simply absent.
          const status = /** @type {any} */ (err)?.status;
          if (status === 404 || status === 400) return null;
          throw new CheckUnavailable();
        }
      })();
      reads.set(key, pending);
    }
    return pending;
  };

  /** Every item of a paged list GET. */
  /**
   * @param {string} operationId
   * @param {Record<string, unknown>} [params]
   */
  const listAll = async (operationId, params = {}) => {
    /** @type {any[]} */
    const out = [];
    /** @type {string | null | undefined} */
    let cursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await read(operationId, cursor ? { ...params, cursor } : params);
      out.push(...(body?.items ?? []));
      cursor = body?.next_cursor;
      if (!cursor) break;
    }
    return out;
  };

  // The overlay: what the entries checked so far have done. `by` is the index of the entry.
  /** @type {Map<string, { exists: boolean, by: number | null }>} */
  const groups = new Map();
  /** @type {Map<string, { exists: boolean, by: number | null }>} */
  const users = new Map();
  /** @type {Map<string, { present: boolean, by: number | null }>} */
  const memberships = new Map();
  /** @type {Map<string, { exists: boolean, by: number | null }>} */
  const clients = new Map();
  /** @type {Map<string, { exists: boolean, by: number | null }>} */
  const services = new Map();
  /** @type {Map<string, Promise<Set<string>>>} */
  const groupsOfUser = new Map();
  /** @type {{ rotatedBy: number | null, ruleCreatedBy: number | null, deletedRules: Set<number> }} */
  const effects = { rotatedBy: null, ruleCreatedBy: null, deletedRules: new Set() };

  /**
   * The key a user has in the overlay: the uuid when the account exists, else the address.
   * @param {string} ref
   * @returns {Promise<{ key: string, id: string | null, agent: boolean, missing: boolean }>}
   */
  const userOf = async (ref) => {
    if (UUID.test(ref)) {
      const body = await read('getUser', { userId: ref });
      return {
        key: `id:${ref.toLowerCase()}`,
        id: body ? ref : null,
        agent: body?.account_type === 'agent',
        missing: !body,
      };
    }
    if (EMAIL.test(ref) && !REFERENCE.test(ref)) {
      const body = await read('getUser', { userId: ref.toLowerCase() });
      if (body) {
        return {
          key: `id:${String(body.id).toLowerCase()}`,
          id: body.id,
          agent: body.account_type === 'agent',
          missing: false,
        };
      }
      return { key: `mail:${ref.toLowerCase()}`, id: null, agent: false, missing: true };
    }
    return { key: `ref:${ref}`, id: null, agent: false, missing: true };
  };

  /**
   * Whether a user exists, after the overlay. An overlay entry (created or deleted by an earlier
   * entry) wins over the live API.
   * @param {{ key: string, missing: boolean }} user
   * @returns {{ exists: boolean, by: number | null }}
   */
  const userState = (user) => {
    const overlay = users.get(user.key);
    if (overlay) return overlay;
    return { exists: !user.missing, by: null };
  };

  /**
   * The group names a user holds live (cached per user).
   * @param {{ key: string, id: string | null }} user
   * @returns {Promise<Set<string>>}
   */
  const liveGroupsOf = (user) => {
    if (!user.id) return Promise.resolve(new Set());
    let pending = groupsOfUser.get(user.id);
    if (!pending) {
      pending = (async () => {
        const body = await read('listUserGroups', { userId: user.id });
        return new Set((body?.items ?? []).map((/** @type {any} */ m) => m.group_name));
      })();
      groupsOfUser.set(user.id, pending);
    }
    return pending;
  };

  /**
   * A group reference (a name or a numeric id) resolved to its name, and its state after the overlay.
   * @param {unknown} ref
   * @returns {Promise<{ name: string, exists: boolean, by: number | null }>}
   */
  const groupOf = async (ref) => {
    const text = String(ref ?? '');
    let name = text;
    /** @type {boolean} */
    let live = false;
    if (/^\d+$/.test(text)) {
      const body = await read('getGroup', { groupId: Number(text) });
      if (body) {
        name = body.name;
        live = true;
      }
    } else {
      const body = await read('getGroup', { groupId: text });
      live = Boolean(body);
    }
    const overlay = groups.get(name);
    if (overlay) return { name, exists: overlay.exists, by: overlay.by };
    return { name, exists: live, by: null };
  };

  /** @type {EntryCheck[]} */
  const results = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const check = await checkOne(item, index);
    results.push(check);
  }
  return results;

  /**
   * @param {Entry} item
   * @param {number} index
   * @returns {Promise<EntryCheck>}
   */
  async function checkOne(item, index) {
    /** @type {string[]} */
    const reasons = [];
    /** @type {Set<number>} */
    const deps = new Set();
    /** @type {(() => void)[]} */
    const apply = [];
    const op = opsById.get(item.operationId);
    const params = item.params ?? {};
    const body = item.body;

    try {
      if (!op) {
        reasons.push('Unknown operation');
        return { ok: false, reasons, dependsOn: [] };
      }
      // The entry's own shape: path parameters and body against the API schema.
      const pathParams = Object.fromEntries(
        op.pathParams.map((/** @type {any} */ p) => [p.name, params[p.name]]),
      );
      for (const p of op.pathParams) {
        if (params[p.name] === undefined) reasons.push(`Missing ${p.name}`);
      }
      if (reasons.length === 0) {
        const checked = validators.get(item.operationId).params({ ...pathParams });
        if (!checked.ok) reasons.push(`Path does not match the API schema`);
      }
      if (op.bodySchema) {
        if (body === undefined || body === null) {
          if (op.bodyRequired) reasons.push('The body is missing');
        } else {
          // A copy: the validator fills in defaults, and the staged entry must not change.
          const checked = validators.get(item.operationId).body(structuredClone(body));
          if (!checked.ok) {
            const paths = checked.details
              .map((/** @type {{ path: string }} */ d) => d.path || '/')
              .join(', ');
            reasons.push(`The body does not match the API schema (${paths})`);
          }
        }
      }
      if (reasons.length > 0) return { ok: false, reasons, dependsOn: [] };

      const dependOn = (/** @type {number | null} */ by) => {
        if (by !== null && by !== undefined) deps.add(by);
      };

      switch (item.operationId) {
        case 'createUser': {
          const email = typeof body?.email === 'string' ? body.email : null;
          if (email && !REFERENCE.test(email)) {
            const user = await userOf(email);
            if (userState(user).exists) reasons.push('A user with this address already exists');
            const key = user.key;
            apply.push(() => users.set(key, { exists: true, by: index }));
          }
          for (const g of body?.groups ?? []) {
            const group = await groupOf(g);
            if (!group.exists) reasons.push(`Group ${group.name} does not exist`);
            else dependOn(group.by);
            if (email) {
              const mKey = `mail:${email.toLowerCase()}\u0000${group.name}`;
              apply.push(() => memberships.set(mKey, { present: true, by: index }));
            }
          }
          break;
        }
        case 'updateUser':
        case 'revokeUserSessions': {
          const user = await userOf(String(params.userId));
          const state = userState(user);
          if (!state.exists) reasons.push('The user does not exist');
          dependOn(state.by);
          break;
        }
        case 'deleteUser': {
          const user = await userOf(String(params.userId));
          const state = userState(user);
          if (!state.exists) reasons.push('The user does not exist');
          dependOn(state.by);
          apply.push(() => users.set(user.key, { exists: false, by: index }));
          break;
        }
        case 'grantMembership':
        case 'revokeMembership': {
          const user = await userOf(String(params.userId));
          const state = userState(user);
          const group = await groupOf(params.groupId);
          if (!state.exists) reasons.push('The user does not exist');
          if (!group.exists) reasons.push(`Group ${group.name} does not exist`);
          dependOn(state.by);
          dependOn(group.by);
          if (reasons.length > 0) break;
          if (item.operationId === 'grantMembership' && user.agent) {
            reasons.push('An agent account cannot be given a group membership');
            break;
          }
          const mKey = `${user.key}\u0000${group.name}`;
          const overlay = memberships.get(mKey);
          const present = overlay ? overlay.present : (await liveGroupsOf(user)).has(group.name);
          if (overlay) dependOn(overlay.by);
          if (item.operationId === 'grantMembership') {
            if (present) reasons.push('The user is already a member of this group');
            apply.push(() => memberships.set(mKey, { present: true, by: index }));
          } else {
            if (!present) reasons.push('The user is not a member of this group');
            apply.push(() => memberships.set(mKey, { present: false, by: index }));
          }
          break;
        }
        case 'createGroup': {
          const name = String(body?.name ?? '');
          if (body?.name === 'admin' && body?.agents_allowed === true) {
            reasons.push('The admin group never accepts agents');
          }
          if (body?.invitable === true && hasPrivilegedPart(name)) {
            reasons.push('A group with a privileged name cannot be invitable');
          }
          const group = await groupOf(name);
          if (group.exists) reasons.push(`Group ${name} already exists`);
          apply.push(() => groups.set(name, { exists: true, by: index }));
          for (const member of body?.members ?? []) {
            const user = await userOf(String(member));
            const state = userState(user);
            if (!state.exists) reasons.push('A member does not exist');
            dependOn(state.by);
            apply.push(() =>
              memberships.set(`${user.key}\u0000${name}`, { present: true, by: index }),
            );
          }
          break;
        }
        case 'updateGroup': {
          const group = await groupOf(params.groupId);
          if (!group.exists) reasons.push(`Group ${group.name} does not exist`);
          dependOn(group.by);
          const newName = body?.name;
          if (newName !== undefined && newName !== group.name) {
            const target = await groupOf(newName);
            if (target.exists) reasons.push(`Group ${newName} already exists`);
            apply.push(() => groups.set(newName, { exists: true, by: index }));
          }
          const finalName = newName ?? group.name;
          if (finalName === 'admin' && body?.agents_allowed === true) {
            reasons.push('The admin group never accepts agents');
          }
          if (body?.invitable === true && hasPrivilegedPart(finalName)) {
            reasons.push('A group with a privileged name cannot be invitable');
          }
          if (reasons.length === 0 && newName !== undefined && newName !== group.name) {
            apply.push(() => groups.set(group.name, { exists: false, by: index }));
          }
          break;
        }
        case 'deleteGroup': {
          const group = await groupOf(params.groupId);
          if (!group.exists) reasons.push(`Group ${group.name} does not exist`);
          dependOn(group.by);
          apply.push(() => groups.set(group.name, { exists: false, by: index }));
          break;
        }
        case 'createGroupRule': {
          const sources = [
            ...(Array.isArray(body?.source_groups) ? body.source_groups : []),
            ...(body?.source_group !== undefined ? [body.source_group] : []),
          ];
          const implied = [
            ...(Array.isArray(body?.implied_groups) ? body.implied_groups : []),
            ...(body?.implied_group !== undefined ? [body.implied_group] : []),
          ];
          for (const ref of [...sources, ...implied]) {
            const group = await groupOf(ref);
            if (!group.exists) reasons.push(`Group ${group.name} does not exist`);
            dependOn(group.by);
          }
          apply.push(() => {
            effects.ruleCreatedBy = index;
          });
          break;
        }
        case 'deleteGroupRule': {
          const ruleId = Number(params.ruleId);
          if (effects.deletedRules.has(ruleId)) {
            reasons.push('This group rule was already deleted by an earlier entry');
          } else {
            const rules = await listAll('listGroupRules');
            const live = rules.some((/** @type {any} */ r) => r.id === ruleId);
            if (!live && effects.ruleCreatedBy === null) reasons.push('Group rule not found');
            if (!live && effects.ruleCreatedBy !== null) dependOn(effects.ruleCreatedBy);
          }
          apply.push(() => effects.deletedRules.add(ruleId));
          break;
        }
        case 'revokeInvitation': {
          const invitations = await listAll('listInvitations');
          if (!invitations.some((/** @type {any} */ i) => i.id === params.invitationId)) {
            reasons.push('Invitation not found');
          }
          break;
        }
        case 'rotateKeys': {
          apply.push(() => {
            effects.rotatedBy = index;
          });
          break;
        }
        case 'retireKey': {
          const keys = await listAll('listKeys', { include_unpublished: true });
          const live = keys.some((/** @type {any} */ k) => k.kid === params.kid);
          if (!live) {
            if (effects.rotatedBy === null) reasons.push('Signing key not found');
            else dependOn(effects.rotatedBy);
          }
          break;
        }
        case 'putClient': {
          apply.push(() => clients.set(String(params.clientId), { exists: true, by: index }));
          break;
        }
        case 'updateClient':
        case 'deleteClient':
        case 'rotateClientSecret':
        case 'adoptClient': {
          const id = String(params.clientId);
          const overlay = clients.get(id);
          const exists = overlay
            ? overlay.exists
            : Boolean(await read('getClient', { clientId: id }));
          if (!exists) reasons.push('The OIDC client does not exist');
          if (overlay) dependOn(overlay.by);
          if (item.operationId === 'deleteClient') {
            apply.push(() => clients.set(id, { exists: false, by: index }));
          }
          break;
        }
        case 'createService': {
          const id = String(params.serviceId);
          const overlay = services.get(id);
          const exists = overlay
            ? overlay.exists
            : Boolean(await read('getService', { serviceId: id }));
          if (exists) reasons.push('The discovery service already exists');
          apply.push(() => services.set(id, { exists: true, by: index }));
          break;
        }
        case 'putService': {
          apply.push(() => services.set(String(params.serviceId), { exists: true, by: index }));
          break;
        }
        case 'updateService':
        case 'deleteService': {
          const id = String(params.serviceId);
          const overlay = services.get(id);
          const exists = overlay
            ? overlay.exists
            : Boolean(await read('getService', { serviceId: id }));
          if (!exists) reasons.push('The discovery service does not exist');
          if (overlay) dependOn(overlay.by);
          if (item.operationId === 'deleteService') {
            apply.push(() => services.set(id, { exists: false, by: index }));
          }
          break;
        }
        default:
          // Other operations are checked by the API schema only.
          break;
      }
    } catch (err) {
      if (err instanceof CheckUnavailable) {
        return { ok: false, reasons: [err.message], dependsOn: [] };
      }
      throw err;
    }

    const ok = reasons.length === 0;
    if (ok) for (const fn of apply) fn();
    return {
      ok,
      reasons,
      dependsOn: [...deps].filter((d) => d !== index).sort((a, b) => a - b),
    };
  }
}

/**
 * The entries an entry's check depends on, as the list numbers the page shows ("needs #2").
 * @param {EntryCheck[]} checks
 * @param {(index: number) => number} [numberOf]
 * @returns {number[][]}
 */
export function dependencyNumbers(checks, numberOf = (i) => i + 1) {
  return checks.map((c) => c.dependsOn.map((i) => numberOf(i)));
}
