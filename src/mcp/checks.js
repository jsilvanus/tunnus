import { createSpecValidators } from '../admin/validate.js';
import { listOperations } from '../admin/spec.js';
import { hasPrivilegedPart } from '../agentRules.js';
import { clientOperations } from '../client/operations.js';
import { reason } from './reasons.js';
import { MASKED_REFERENCE_PREFIX } from './identity.js';

/**
 * Checks run before an entry is staged, and again before a web run (docs/cli-mcp.md, "Checks").
 *
 * An entry is checked against the live API (GET operations only) plus the effects of the entries
 * before it in the same list. Users and groups are tracked as records, not by their names: a group
 * renamed by an earlier entry is still the same group for later entries (by its id, or by the record
 * an earlier create made), and a group deleted and created again is a new group with no memberships.
 * Where the answer depends on something the API decides at run time (a reference this module cannot
 * resolve, a default group of a new user, a list cut short by the page limit), the check allows the
 * entry: the API has the last word when the run happens.
 *
 * Reasons never contain a user id, an address or a name of a person. Group names, client and service
 * ids, key ids and entry numbers may appear ("is deleted by #5"). A reason is a message key with its
 * parameters (src/mcp/reasons.js), translated where it is shown.
 *
 * With `neutral` (the restricted identity modes), a duplicate address is not refused: whether an
 * address already has an account is not said, so a create or an address change with a taken address
 * stages. The Changes page (not neutral) shows that conflict before anything runs.
 *
 * The GET calls made for checking are internal reads: the API does not audit them (see docs/cli-mcp.md).
 *
 * In the restricted identity modes an earlier entry's user reference may be `ref:masked_<n>` (see
 * maskEarlierEntries in identity.js): an unknown user, never read, never missing. A `subject:` value
 * (an unlinked identity in createUser) is not a user yet and is not checked either.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REFERENCE = /^(pseudo|ref):/;
const MAX_PAGES = 20;

/**
 * @typedef {{ operationId: string, command?: string, params?: any, body?: any, id: string }} Entry
 * @typedef {{
 *   ok: boolean,
 *   reasons: import('./reasons.js').Reason[],
 *   dependsOn: number[],
 * }} EntryCheck
 * @typedef {(op: any, args: { params: Record<string, unknown>, internal?: boolean }) => Promise<{ status: number, body: any }>} CallApi
 * @typedef {{
 *   uid: number,
 *   id: string | null,
 *   email: string | null,
 *   emailBy: number | null,
 *   agent: boolean,
 *   created: boolean,
 *   exists: boolean | 'unknown',
 *   by: number | null,
 * }} UserRec
 * @typedef {{
 *   uid: number,
 *   id: number | null,
 *   name: string,
 *   liveName: string | null,
 *   exists: boolean,
 *   by: number | null,
 * }} GroupRec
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
 * The last record that matches. A record that still exists wins over a deleted one: a deleted user or
 * group can hold the address or name that a live one has taken since (see the checks in tests).
 * @template {{ exists: boolean | 'unknown' }} T
 * @param {T[]} list
 * @param {(item: T) => boolean} test
 * @returns {T | undefined}
 */
function lastWhere(list, test) {
  /** @type {T | undefined} */
  let deleted;
  for (let i = list.length - 1; i >= 0; i--) {
    if (!test(list[i])) continue;
    if (list[i].exists !== false) return list[i];
    deleted ??= list[i];
  }
  return deleted;
}

/**
 * Check a list of entries in order. `items` may be the whole list or a selection of it.
 * @param {Entry[]} items
 * @param {{
 *   spec: any,
 *   callApi: CallApi,
 *   neutral?: boolean,
 *   numberOf?: (index: number) => number,
 * }} options `numberOf` gives the number an entry shows as in a reason (default: its position + 1)
 * @returns {Promise<EntryCheck[]>}
 */
export async function checkEntries(
  items,
  { spec, callApi, neutral = false, numberOf = (index) => index + 1 },
) {
  const { validators, opsById } = compiled(spec);
  /** @type {Map<string, Promise<any>>} */
  const reads = new Map();
  /**
   * A GET through the API, memoised for this run. A 404 or 400 is `null`; any other failure is
   * unavailable.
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
          const res = await callApi(op, { params, internal: true });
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

  /**
   * Every item of a paged list GET. `complete` is false when the page limit cut the list short.
   * @param {string} operationId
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
      if (!cursor) return { items: out, complete: true };
    }
    return { items: out, complete: false };
  };

  /** @type {UserRec[]} */
  const userRecs = [];
  /** @type {Map<string, UserRec>} */
  const unknownUsers = new Map();
  /** @type {GroupRec[]} */
  const groupRecs = [];
  let uidSeq = 0;
  /** @type {Map<string, Promise<Set<string>>>} */
  const liveGroupNames = new Map();
  /** @type {Map<string, { present: boolean, by: number | null }>} */
  const memberships = new Map();
  /** @type {Map<string, { exists: boolean, by: number | null }>} */
  const clients = new Map();
  /** @type {Map<string, { exists: boolean, by: number | null }>} */
  const services = new Map();
  /** @type {{ rotatedBy: number | null, ruleCreatedBy: number | null, deletedRules: Set<number> }} */
  const effects = { rotatedBy: null, ruleCreatedBy: null, deletedRules: new Set() };

  /** @param {Omit<UserRec, 'uid'>} fields */
  const pushUser = (fields) => {
    const rec = { uid: ++uidSeq, ...fields };
    userRecs.push(rec);
    return rec;
  };
  /** @param {Omit<GroupRec, 'uid'>} fields */
  const pushGroup = (fields) => {
    const rec = { uid: ++uidSeq, ...fields };
    groupRecs.push(rec);
    return rec;
  };

  /** A user record from a live account. @param {any} body */
  const liveUser = (body) => {
    const id = String(body.id).toLowerCase();
    const found = lastWhere(userRecs, (u) => u.id === id);
    if (found) return found;
    return pushUser({
      id,
      email: typeof body.email === 'string' ? body.email.toLowerCase() : null,
      emailBy: null,
      agent: body.account_type === 'agent',
      created: false,
      exists: true,
      by: null,
    });
  };

  /**
   * The user a reference names, after the entries checked so far. `by` is the entry the answer
   * depends on, if any. `rec` is null when the user does not exist (and cannot be made to).
   * @param {unknown} ref
   * @returns {Promise<{ rec: UserRec | null, exists: boolean | 'unknown', by: number | null }>}
   */
  const userFor = async (ref) => {
    const text = String(ref ?? '');
    if (UUID.test(text)) {
      const id = text.toLowerCase();
      const known = lastWhere(userRecs, (u) => u.id === id);
      if (known) return { rec: known, exists: known.exists, by: known.by };
      const body = await read('getUser', { userId: text });
      if (!body) return { rec: null, exists: false, by: null };
      const rec = liveUser(body);
      return { rec, exists: rec.exists, by: rec.by };
    }
    if (EMAIL.test(text) && !REFERENCE.test(text)) {
      const mail = text.toLowerCase();
      const candidate = lastWhere(userRecs, (u) => u.email === mail);
      if (candidate) {
        return candidate.exists
          ? { rec: candidate, exists: true, by: candidate.emailBy ?? candidate.by }
          : { rec: candidate, exists: false, by: candidate.by };
      }
      const body = await read('getUser', { userId: mail });
      if (!body) return { rec: null, exists: false, by: null };
      const rec = liveUser(body);
      // The live account has changed its address in the overlay: this address no longer names it.
      if (rec.email !== mail && rec.exists) return { rec: null, exists: false, by: null };
      return { rec, exists: rec.exists, by: rec.exists ? (rec.emailBy ?? rec.by) : rec.by };
    }
    // A pseudo:/ref: reference this module may not resolve (no identity object locally): unknown.
    // A masked reference (an earlier entry of another form, see identity.js) is never read.
    const body =
      REFERENCE.test(text) && !text.startsWith(MASKED_REFERENCE_PREFIX)
        ? await read('getUser', { userId: text })
        : null;
    if (body) {
      const rec = liveUser(body);
      return { rec, exists: rec.exists, by: rec.by };
    }
    let unknown = unknownUsers.get(text);
    if (!unknown) {
      unknown = pushUser({
        id: null,
        email: null,
        emailBy: null,
        agent: false,
        created: false,
        exists: 'unknown',
        by: null,
      });
      unknownUsers.set(text, unknown);
    }
    return { rec: unknown, exists: 'unknown', by: null };
  };

  /**
   * The groups a live user holds, by name (cached per user).
   * @param {string} userId
   * @returns {Promise<Set<string>>}
   */
  const liveGroupsOf = (userId) => {
    let pending = liveGroupNames.get(userId);
    if (!pending) {
      pending = (async () => {
        const body = await read('listUserGroups', { userId });
        return new Set((body?.items ?? []).map((/** @type {any} */ m) => m.group_name));
      })();
      liveGroupNames.set(userId, pending);
    }
    return pending;
  };

  /**
   * A group reference, resolved to its record. A name is looked up by name; a numeric reference is
   * an id, and the name lookup is tried too (a group may be named with digits).
   * @param {unknown} ref
   * @returns {Promise<{ rec: GroupRec | null, name: string, exists: boolean, by: number | null }>}
   */
  const groupFor = async (ref) => {
    const text = String(ref ?? '');
    if (!/^\d+$/.test(text)) return groupByName(text);
    const id = Number(text);
    const byId = await groupById(id);
    if (byId.exists) return byId;
    const byName = await groupByName(text);
    if (byName.exists) return byName;
    return byId.rec ? byId : byName;
  };

  /** @param {number} id */
  const groupById = async (id) => {
    let rec = lastWhere(groupRecs, (g) => g.id === id);
    if (!rec) {
      const body = await read('getGroup', { groupId: id });
      if (body) {
        rec = pushGroup({
          id,
          name: String(body.name),
          liveName: String(body.name),
          exists: true,
          by: null,
        });
      }
    }
    if (!rec) return { rec: null, name: `#${id}`, exists: false, by: null };
    return { rec, name: rec.name, exists: rec.exists, by: rec.by };
  };

  /**
   * A group by its name, after the overlay. A live group whose name the overlay changed is not the
   * group that name names any more.
   * @param {string} name
   */
  const groupByName = async (name) => {
    const last = lastWhere(groupRecs, (g) => g.name === name);
    if (last) {
      return { rec: last, name, exists: last.exists, by: last.by };
    }
    const body = await read('getGroup', { groupId: name });
    if (!body) return { rec: null, name, exists: false, by: null };
    const id = Number(body.id);
    let rec = lastWhere(groupRecs, (g) => g.id === id);
    if (!rec) {
      rec = pushGroup({
        id,
        name: String(body.name),
        liveName: String(body.name),
        exists: true,
        by: null,
      });
    }
    if (rec.name !== name) return { rec, name, exists: false, by: rec.by };
    return { rec, name, exists: rec.exists, by: rec.by };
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
    /** @type {import('./reasons.js').Reason[]} */
    const reasons = [];
    /** @type {Set<number>} */
    const deps = new Set();
    /** @type {(() => void)[]} */
    const apply = [];
    const op = opsById.get(item.operationId);
    const params = item.params ?? {};
    const body = item.body;
    const dependOn = (/** @type {number | null | undefined} */ by) => {
      if (by !== null && by !== undefined) deps.add(by);
    };
    /** @param {any} user a lookup result: { rec, by, exists } */
    const userGone = (user) =>
      user.rec && user.rec.exists === false && user.by !== null
        ? reason('check_user_deleted_by', { entry: numberOf(user.by) })
        : reason('check_user_missing');
    /** @param {any} group a lookup result: { rec, name, by, exists } */
    const groupGone = (group) =>
      group.rec && group.rec.exists === false && group.by !== null
        ? reason('check_group_deleted_by', { group: group.name, entry: numberOf(group.by) })
        : reason('check_group_missing', { group: group.name });

    try {
      if (!op) {
        reasons.push(reason('check_unknown_operation'));
        return { ok: false, reasons, dependsOn: [] };
      }
      // The entry's own shape: path parameters and body against the API schema.
      const pathParams = Object.fromEntries(
        op.pathParams.map((/** @type {any} */ p) => [p.name, params[p.name]]),
      );
      for (const p of op.pathParams) {
        if (params[p.name] === undefined)
          reasons.push(reason('check_missing_param', { name: p.name }));
      }
      if (reasons.length === 0) {
        const checked = validators.get(item.operationId).params({ ...pathParams });
        if (!checked.ok) reasons.push(reason('check_path_schema'));
      }
      if (op.bodySchema) {
        if (body === undefined || body === null) {
          if (op.bodyRequired) reasons.push(reason('check_body_missing'));
        } else {
          // A copy: the validator fills in defaults, and the staged entry must not change.
          const checked = validators.get(item.operationId).body(structuredClone(body));
          if (!checked.ok) {
            const paths = checked.details
              .map((/** @type {{ path: string }} */ d) => d.path || '/')
              .join(', ');
            reasons.push(reason('check_body_schema', { paths }));
          }
        }
      }
      if (reasons.length > 0) return { ok: false, reasons, dependsOn: [] };

      switch (item.operationId) {
        case 'createInvitation': {
          // The leader and group rules are checked when it runs, for the person who runs it. Here: the
          // groups exist, so a typo does not wait for a run.
          for (const id of Array.isArray(body?.groupIds) ? body.groupIds : []) {
            const group = await groupById(Number(id));
            if (group.exists === false)
              reasons.push(reason('check_group_missing', { group: group.name }));
          }
          break;
        }
        case 'createUser': {
          const email = typeof body?.email === 'string' ? body.email.toLowerCase() : null;
          const isAgent = body?.account_type === 'agent';
          /** @type {Omit<UserRec, 'uid'> | null} */
          let fresh = null;
          /** @type {UserRec | null} */
          let newRec = null;
          if (email && !REFERENCE.test(email)) {
            const user = await userFor(email);
            if (user.exists === true && !neutral) reasons.push(reason('check_address_taken'));
            dependOn(user.by);
            fresh = {
              id: null,
              email,
              emailBy: null,
              agent: isAgent,
              created: true,
              exists: true,
              by: index,
            };
            apply.push(() => {
              newRec = pushUser(/** @type {Omit<UserRec, 'uid'>} */ (fresh));
            });
          }
          for (const g of body?.groups ?? []) {
            const group = await groupFor(g);
            if (!group.exists) reasons.push(groupGone(group));
            dependOn(group.by);
            if (group.rec) {
              const grec = group.rec;
              apply.push(() => {
                if (newRec)
                  memberships.set(`${newRec.uid}|${grec.uid}`, { present: true, by: index });
              });
            }
          }
          break;
        }
        case 'updateUser':
        case 'revokeUserSessions': {
          const user = await userFor(params.userId);
          if (user.exists === false) reasons.push(userGone(user));
          dependOn(user.by);
          if (item.operationId === 'updateUser' && typeof body?.email === 'string' && user.rec) {
            const mail = body.email.toLowerCase();
            const other = await userFor(mail);
            if (!neutral && other.exists === true && other.rec && other.rec.uid !== user.rec.uid) {
              reasons.push(reason('check_address_taken'));
            }
            const rec = user.rec;
            apply.push(() => {
              rec.email = mail;
              rec.emailBy = index;
            });
          }
          break;
        }
        case 'deleteUser': {
          const user = await userFor(params.userId);
          if (user.exists === false) reasons.push(userGone(user));
          dependOn(user.by);
          if (user.rec) {
            const rec = user.rec;
            apply.push(() => {
              rec.exists = false;
              rec.by = index;
            });
          }
          break;
        }
        case 'grantMembership':
        case 'revokeMembership': {
          const user = await userFor(params.userId);
          const group = await groupFor(params.groupId);
          if (user.exists === false) reasons.push(userGone(user));
          if (!group.exists) reasons.push(groupGone(group));
          dependOn(user.by);
          dependOn(group.by);
          if (reasons.length > 0 || !user.rec || !group.rec) break;
          if (item.operationId === 'grantMembership' && user.rec.agent) {
            reasons.push(reason('check_agent_no_membership'));
            break;
          }
          const key = `${user.rec.uid}|${group.rec.uid}`;
          const overlay = memberships.get(key);
          if (overlay) dependOn(overlay.by);
          const present = overlay ? overlay.present : await presentLive(user.rec, group.rec);
          if (item.operationId === 'grantMembership') {
            if (present === true) reasons.push(reason('check_already_member'));
            apply.push(() => memberships.set(key, { present: true, by: index }));
          } else {
            if (present === false) reasons.push(reason('check_not_member'));
            apply.push(() => memberships.set(key, { present: false, by: index }));
          }
          break;
        }
        case 'createGroup': {
          const name = String(body?.name ?? '');
          if (body?.name === 'admin' && body?.agents_allowed === true) {
            reasons.push(reason('check_admin_no_agents'));
          }
          if (body?.invitable === true && hasPrivilegedPart(name)) {
            reasons.push(reason('check_invitable_privileged'));
          }
          const existing = await groupByName(name);
          if (existing.exists) reasons.push(reason('check_group_exists', { group: name }));
          dependOn(existing.by);
          /** @type {GroupRec} */
          const fresh = { uid: 0, id: null, name, liveName: null, exists: true, by: index };
          /** @type {UserRec[]} */
          const memberRecs = [];
          for (const member of body?.members ?? []) {
            const user = await userFor(member);
            if (user.exists === false) reasons.push(reason('check_member_missing'));
            dependOn(user.by);
            if (user.rec) memberRecs.push(user.rec);
          }
          apply.push(() => {
            const rec = pushGroup(fresh);
            for (const urec of memberRecs) {
              memberships.set(`${urec.uid}|${rec.uid}`, { present: true, by: index });
            }
          });
          break;
        }
        case 'updateGroup': {
          const group = await groupFor(params.groupId);
          if (!group.exists) reasons.push(groupGone(group));
          dependOn(group.by);
          const newName = body?.name;
          if (newName !== undefined && newName !== group.name) {
            const target = await groupByName(newName);
            if (target.exists) reasons.push(reason('check_group_exists', { group: newName }));
            dependOn(target.by);
          }
          const finalName = newName ?? group.name;
          if (finalName === 'admin' && body?.agents_allowed === true) {
            reasons.push(reason('check_admin_no_agents'));
          }
          if (body?.invitable === true && hasPrivilegedPart(finalName)) {
            reasons.push(reason('check_invitable_privileged'));
          }
          if (group.rec && newName !== undefined && newName !== group.name) {
            const rec = group.rec;
            apply.push(() => {
              rec.name = newName;
              rec.by = index;
            });
          }
          break;
        }
        case 'deleteGroup': {
          const group = await groupFor(params.groupId);
          if (!group.exists) reasons.push(groupGone(group));
          dependOn(group.by);
          if (group.rec) {
            const rec = group.rec;
            apply.push(() => {
              rec.exists = false;
              rec.by = index;
            });
          }
          break;
        }
        case 'createGroupRule': {
          // The handler takes the plural list when it is a non-empty array, else the singular field.
          const useList = (/** @type {unknown} */ list) => Array.isArray(list) && list.length > 0;
          const sources = useList(body?.source_groups)
            ? body.source_groups
            : [body?.source_group].filter((v) => v !== undefined && v !== null);
          const implied = useList(body?.implied_groups)
            ? body.implied_groups
            : [body?.implied_group].filter((v) => v !== undefined && v !== null);
          if (sources.length === 0) reasons.push(reason('check_rule_needs_source'));
          if (implied.length === 0) reasons.push(reason('check_rule_needs_implied'));
          for (const ref of [...sources, ...implied]) {
            const group = await groupFor(ref);
            if (!group.exists) reasons.push(groupGone(group));
            dependOn(group.by);
          }
          for (const src of sources) {
            for (const imp of implied) {
              if (String(src) === String(imp)) {
                reasons.push(reason('check_rule_same_groups'));
              }
            }
          }
          apply.push(() => {
            effects.ruleCreatedBy = index;
          });
          break;
        }
        case 'deleteGroupRule': {
          const ruleId = Number(params.ruleId);
          if (effects.deletedRules.has(ruleId)) {
            reasons.push(reason('check_rule_deleted_earlier'));
          } else {
            const { items: rules, complete } = await listAll('listGroupRules');
            const live = rules.some((/** @type {any} */ r) => r.id === ruleId);
            if (!live && effects.ruleCreatedBy === null && complete) {
              reasons.push(reason('check_rule_not_found'));
            }
            if (!live && effects.ruleCreatedBy !== null) dependOn(effects.ruleCreatedBy);
          }
          apply.push(() => effects.deletedRules.add(ruleId));
          break;
        }
        case 'revokeInvitation': {
          const { items: invitations, complete } = await listAll('listInvitations');
          // Ids are UUIDs: the same id in any letter case is the same invitation.
          // A reference (`inv:`) of a restricted listing is compared as a reference; a raw id is not
          // in such a listing, so it is not found here.
          const wanted = String(params.invitationId ?? '');
          const live = wanted.startsWith('inv:')
            ? invitations.some((/** @type {any} */ i) => String(i.reference ?? '') === wanted)
            : invitations.some(
                (/** @type {any} */ i) => String(i.id ?? '').toLowerCase() === wanted.toLowerCase(),
              );
          if (!live && complete) reasons.push(reason('check_invitation_not_found'));
          break;
        }
        case 'rotateKeys': {
          apply.push(() => {
            effects.rotatedBy = index;
          });
          break;
        }
        case 'retireKey': {
          const { items: keys, complete } = await listAll('listKeys', {
            include_unpublished: true,
          });
          const live = keys.some((/** @type {any} */ k) => k.kid === params.kid);
          if (!live) {
            if (effects.rotatedBy === null) {
              if (complete) reasons.push(reason('check_key_not_found'));
            } else {
              dependOn(effects.rotatedBy);
            }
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
          if (!exists) reasons.push(reason('check_client_missing'));
          if (overlay) dependOn(overlay.by);
          if (item.operationId === 'deleteClient') {
            apply.push(() => clients.set(id, { exists: false, by: index }));
          }
          break;
        }
        case 'createService': {
          // The service id is in the body: there is no path parameter on this operation.
          const id = String(body?.id ?? '');
          const overlay = services.get(id);
          const exists = overlay
            ? overlay.exists
            : Boolean(await read('getService', { serviceId: id }));
          if (exists) reasons.push(reason('check_service_exists'));
          if (overlay) dependOn(overlay.by);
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
          if (!exists) reasons.push(reason('check_service_missing'));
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
        return { ok: false, reasons: [reason('check_unavailable')], dependsOn: [] };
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

  /**
   * Whether a user holds a group, live, for a user and group records (not yet changed by an entry).
   * 'unknown' when the answer is not the API's to give here: a user created by the list (its default
   * groups are not exposed) or a reference this module could not resolve.
   * @param {UserRec} user
   * @param {GroupRec} group
   * @returns {Promise<boolean | 'unknown'>}
   */
  async function presentLive(user, group) {
    if (user.created || user.exists === 'unknown') return 'unknown';
    if (group.liveName === null || user.id === null) return false;
    const names = await liveGroupsOf(user.id);
    return names.has(group.liveName);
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
