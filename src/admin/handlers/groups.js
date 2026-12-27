import { AdminError } from '../errors.js';
import { page } from '../paging.js';
import { hasPrivilegedPart, isGroupAllowedForAgents } from '../../agentRules.js';
import { reservedGroupNameError } from '../../reservedGroups.js';
import { agentIdsHoldingGroup, endAgentsSessions, revokeAgentSessions } from '../../agents.js';
import { logger, errorFields } from '../../logger.js';
import { groupJson, membershipJson } from '../serialize.js';
import {
  conflict,
  cursorField,
  emailKeyset,
  inTransaction,
  isForeignKeyViolation,
  isUniqueViolation,
  listingCursor,
  listingKeyOf,
  notFound,
  resolveGroup,
  resolveUser,
} from '../handlerHelpers.js';

/** @typedef {import('../types.js').HandlerContext} HandlerContext */
/** @typedef {import('../types.js').HandlerResult} HandlerResult */
/** @typedef {import('../../accounts.js').Queryable} Queryable */

const GROUP_SELECT = `SELECT g.id, g.name, g.description, g.agents_allowed, g.invitable, count(ug.user_id)::int AS member_count
  FROM groups g
  LEFT JOIN user_groups ug ON ug.group_id = g.id`;
const GROUP_GROUP_BY = 'GROUP BY g.id';

const MEMBERSHIP_SELECT = `SELECT u.id AS user_id, u.email, u.display_name,
       g.id AS group_id, g.name AS group_name, ug.granted_by, ug.granted_at
  FROM user_groups ug
  JOIN users u ON u.id = ug.user_id
  JOIN groups g ON g.id = ug.group_id`;

/**
 * @param {Queryable} db
 * @param {number} id
 */
async function findGroup(db, id) {
  const { rows } = await db.query(`${GROUP_SELECT} WHERE g.id = $1 ${GROUP_GROUP_BY}`, [id]);
  return rows[0];
}

/**
 * @param {Queryable} db
 * @param {string} userId
 * @param {number} groupId
 */
async function findMembership(db, userId, groupId) {
  const { rows } = await db.query(
    `${MEMBERSHIP_SELECT} WHERE ug.user_id = $1 AND ug.group_id = $2`,
    [userId, groupId],
  );
  return rows[0];
}

/** @param {unknown} err */
function mapNameConflict(err) {
  if (isUniqueViolation(err)) return conflict('Group name already exists');
  return err;
}

/**
 * Logout for agents that lost a group, then a second revoke of their sessions.
 * @param {HandlerContext} ctx
 * @param {string[]} agentIds
 * @param {string} reason
 */
async function endAgentsAfterGroupChange(ctx, agentIds, reason) {
  const deps = { pool: ctx.pool, config: ctx.config, getProvider: ctx.getProvider };
  try {
    await endAgentsSessions(deps, agentIds, reason);
  } catch (err) {
    logger.warn({ err: errorFields(err) }, 'ending agent sessions after a group change failed');
  }
  await revokeAgentSessions(ctx.pool, agentIds);
}

/** @param {string} name */
const defaultGroupConflict = (name) =>
  new AdminError(409, 'default_group', `"${name}" is a default group`);

/**
 * A reserved parish slug (see src/reservedGroups.js) is refused with 400.
 * @param {string} message
 */
const reservedNameConflict = (message) =>
  new AdminError(400, 'invalid_request', message, [
    { path: '/name', message: 'reserved group name' },
  ]);

/**
 * A group with a privileged name part cannot be given through invitations (docs/invitations-plan.md).
 * @param {string} name
 */
const notInvitableConflict = (name) =>
  new AdminError(
    409,
    'group_not_invitable',
    `"${name}" has a privileged name and cannot be invitable`,
  );

export const handlers = {
  /**
   * Ordered by name; keyset paging on name. Name is exact; prefix includes the exact path and descendants.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async listGroups(ctx) {
    const { name, prefix, limit } = ctx.query;
    const after =
      ctx.query.cursor === undefined
        ? null
        : cursorField(ctx.query.cursor, 'name', ctx.config.keyEncryptionSecret);
    const { rows } = await ctx.pool.query(
      `${GROUP_SELECT}
        WHERE ($1::text IS NULL OR g.name = $1)
          AND ($2::text IS NULL OR g.name = $2 OR left(g.name, length($2) + 1) = $2 || '/')
          AND ($3::text IS NULL OR g.name > $3)
        ${GROUP_GROUP_BY}
        ORDER BY g.name
        LIMIT $4`,
      [name ?? null, prefix ?? null, after, limit + 1],
    );
    const result = page(rows, limit, (row) => ({ name: row.name }), ctx.config.keyEncryptionSecret);
    return {
      body: {
        items: result.items.map((row) => groupJson(row, ctx.config.defaultGroups)),
        next_cursor: result.next_cursor,
      },
    };
  },

  /**
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async createGroup(ctx) {
    const { name, description, members } = ctx.body;
    const invitable = ctx.body.invitable === true;
    // Agents are refused unless the creator says so: no flag stores false. An explicit `null` leaves
    // agents to the name rule (as in updateGroup); `true` and `false` are stored as given.
    const agentsAllowed = ctx.body.agents_allowed === undefined ? false : ctx.body.agents_allowed;
    const reserved = reservedGroupNameError(name);
    if (reserved) throw reservedNameConflict(reserved);
    if (invitable && hasPrivilegedPart(name)) throw notInvitableConflict(name);
    if (name === 'admin' && agentsAllowed === true) {
      throw new AdminError(400, 'invalid_request', 'The admin group never accepts agents', [
        { path: '/agents_allowed', message: 'not allowed for the admin group' },
      ]);
    }
    let id;
    try {
      id = await inTransaction(ctx.pool, async (client) => {
        const { rows } = await client.query(
          'INSERT INTO groups (name, description, invitable, agents_allowed) VALUES ($1, $2, $3, $4) RETURNING id',
          [name, description, invitable, agentsAllowed],
        );
        const newId = Number(rows[0].id);
        if (Array.isArray(members) && members.length > 0) {
          for (const member of members) {
            const user = await resolveUser(client, member, { personOnly: true });
            await client.query(
              `INSERT INTO user_groups (user_id, group_id, granted_by) VALUES ($1, $2, $3)
               ON CONFLICT (user_id, group_id) DO NOTHING`,
              [user.id, newId, ctx.actor?.userId ?? null],
            );
          }
        }
        return newId;
      });
    } catch (err) {
      throw mapNameConflict(err);
    }
    const row = await findGroup(ctx.pool, id);
    return {
      status: 201,
      body: groupJson(row, ctx.config.defaultGroups),
      audit: { targetType: 'group', targetId: String(id), details: { name, invitable } },
    };
  },

  /**
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async getGroup(ctx) {
    const target = await resolveGroup(ctx.pool, ctx.params.groupId);
    const row = await findGroup(ctx.pool, target.id);
    if (!row) throw notFound('Group not found');
    return { body: groupJson(row, ctx.config.defaultGroups) };
  },

  /**
   * Renaming a default group, or renaming any group to a default name, is `default_group`.
   * The description of a default group can change. `agents_allowed` sets whether agents may hold
   * the group (null: the name rule decides). Runs in one transaction. When the change takes the
   * group away from agents, their sessions end with back-channel logout after the commit.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async updateGroup(ctx) {
    const groupRef = ctx.params.groupId;
    const { name, description, agents_allowed: agentsAllowed, invitable } = ctx.body;
    const defaults = ctx.config.defaultGroups;

    let result;
    try {
      result = await inTransaction(ctx.pool, async (client) => {
        const target = await resolveGroup(client, groupRef);
        const groupId = Number(target.id);
        const { rows } = await client.query(
          'SELECT name, description, agents_allowed, invitable FROM groups WHERE id = $1 FOR UPDATE',
          [groupId],
        );
        const before = rows[0];
        if (!before) throw notFound('Group not found');

        const renamed = name !== undefined && name !== before.name;
        const reserved = renamed ? reservedGroupNameError(name) : null;
        if (reserved) throw reservedNameConflict(reserved);
        if (renamed && defaults.includes(before.name)) throw defaultGroupConflict(before.name);
        if (renamed && defaults.includes(name)) throw defaultGroupConflict(name);
        // The name the group has after this change decides whether it may be invitable.
        const finalName = name ?? before.name;
        const finalInvitable = invitable ?? before.invitable;
        if (finalInvitable && hasPrivilegedPart(finalName)) throw notInvitableConflict(finalName);

        const afterName = name ?? before.name;
        const afterFlag = agentsAllowed !== undefined ? agentsAllowed : before.agents_allowed;
        if (afterName === 'admin' && afterFlag === true) {
          throw new AdminError(400, 'invalid_request', 'The admin group never accepts agents', [
            { path: '/agents_allowed', message: 'not allowed for the admin group' },
          ]);
        }
        const losesAgentAccess =
          isGroupAllowedForAgents(before.name, before.agents_allowed) &&
          !isGroupAllowedForAgents(afterName, afterFlag);

        await client.query(
          `UPDATE groups
              SET name = COALESCE($2, name),
                  description = COALESCE($3, description),
                  agents_allowed = CASE WHEN $4::boolean THEN $5::boolean ELSE agents_allowed END,
                  invitable = COALESCE($6, invitable)
            WHERE id = $1`,
          [
            groupId,
            name ?? null,
            description ?? null,
            agentsAllowed !== undefined,
            agentsAllowed ?? null,
            invitable ?? null,
          ],
        );
        /** @type {string[]} */
        const fields = [];
        if (renamed) fields.push('name');
        if (description !== undefined && description !== before.description)
          fields.push('description');
        if (agentsAllowed !== undefined && agentsAllowed !== before.agents_allowed)
          fields.push('agents_allowed');
        if (invitable !== undefined && invitable !== before.invitable) fields.push('invitable');
        const agentIds = losesAgentAccess ? await agentIdsHoldingGroup(client, groupId) : [];
        return { row: await findGroup(client, groupId), fields, groupId, agentIds };
      });
    } catch (err) {
      throw mapNameConflict(err);
    }
    if (result.agentIds.length > 0) {
      await endAgentsAfterGroupChange(ctx, result.agentIds, 'agent_group_removed');
    }
    return {
      body: groupJson(result.row, defaults),
      audit: {
        targetType: 'group',
        targetId: String(result.groupId),
        details: { fields: result.fields },
      },
    };
  },

  /**
   * Memberships are removed with the group. Runs in one transaction. Agents that held the group
   * lose it: their sessions end with back-channel logout after the commit.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async deleteGroup(ctx) {
    const groupRef = ctx.params.groupId;
    const { groupId, name, agentIds } = await inTransaction(ctx.pool, async (client) => {
      const target = await resolveGroup(client, groupRef);
      const gid = Number(target.id);
      const { rows } = await client.query('SELECT name FROM groups WHERE id = $1 FOR UPDATE', [
        gid,
      ]);
      if (!rows[0]) throw notFound('Group not found');
      if (ctx.config.defaultGroups.includes(rows[0].name)) {
        throw defaultGroupConflict(rows[0].name);
      }
      const holders = await agentIdsHoldingGroup(client, gid);
      await client.query('DELETE FROM groups WHERE id = $1', [gid]);
      return { groupId: gid, name: rows[0].name, agentIds: holders };
    });
    if (agentIds.length > 0) {
      await endAgentsAfterGroupChange(ctx, agentIds, 'agent_group_removed');
    }
    return {
      status: 204,
      audit: { targetType: 'group', targetId: String(groupId), details: { name } },
    };
  },

  /**
   * The user's memberships, ordered by group name. Not paged.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async listUserGroups(ctx) {
    const user = await resolveUser(ctx.pool, ctx.params.userId);
    const { rows } = await ctx.pool.query(
      `${MEMBERSHIP_SELECT} WHERE ug.user_id = $1 ORDER BY g.name`,
      [user.id],
    );
    return { body: { items: rows.map(membershipJson) } };
  },

  /**
   * Members ordered by email, people without an address last (then by id). Keyset paging.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async listGroupMembers(ctx) {
    const target = await resolveGroup(ctx.pool, ctx.params.groupId);
    const groupId = Number(target.id);
    const { limit } = ctx.query;
    const identityMode = /** @type {{ identityMode?: string }} */ (ctx).identityMode;
    const restricted = Boolean(identityMode && identityMode !== 'open');
    // Restricted modes list in a random order per listing (docs/mcp-unlinkable-identities.md, rule 6).
    const listing = restricted
      ? listingCursor(ctx.query.cursor, ctx.config.keyEncryptionSecret, ctx)
      : null;
    const after = restricted
      ? { mode: 0, email: null, id: null }
      : emailKeyset(ctx.query.cursor, ctx.config.keyEncryptionSecret);
    const randomWhere = restricted
      ? `
          AND ($6::text IS NULL OR encode(sha256(convert_to($5::text || u.id::text, 'UTF8')), 'hex') > $6::text)`
      : '';
    const orderBy = restricted
      ? "encode(sha256(convert_to($5::text || u.id::text, 'UTF8')), 'hex') ASC"
      : 'u.email ASC NULLS LAST, u.id ASC';
    const { rows } = await ctx.pool.query(
      `${MEMBERSHIP_SELECT}
        WHERE ug.group_id = $1
          AND ($2::int = 0
               OR ($2::int = 1 AND (u.email > $3::text OR u.email IS NULL))
               OR ($2::int = 2 AND u.email IS NULL AND u.id > $4::uuid))${randomWhere}
        ORDER BY ${orderBy}
        LIMIT $${restricted ? 7 : 5}`,
      restricted
        ? [
            groupId,
            after.mode,
            after.email,
            after.id,
            listing?.seed ?? null,
            listing?.after ?? null,
            limit + 1,
          ]
        : [groupId, after.mode, after.email, after.id, limit + 1],
    );
    const result = page(
      rows,
      limit,
      listing
        ? listingKeyOf(listing.seed, listing.sessionHash)
        : (/** @type {any} */ row) => ({ email: row.email, id: row.user_id }),
      ctx.config.keyEncryptionSecret,
    );
    return {
      body: { items: result.items.map(membershipJson), next_cursor: result.next_cursor },
    };
  },

  /**
   * 201 when the membership is new, 200 with the existing membership otherwise.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async grantMembership(ctx) {
    const [group, user] = await Promise.all([
      resolveGroup(ctx.pool, ctx.params.groupId),
      resolveUser(ctx.pool, ctx.params.userId, { personOnly: true }),
    ]);
    const groupId = Number(group.id);
    const userId = String(user.id);

    let inserted;
    try {
      const { rows } = await ctx.pool.query(
        `INSERT INTO user_groups (user_id, group_id, granted_by) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, group_id) DO NOTHING
         RETURNING granted_at`,
        [userId, groupId, ctx.actor.userId],
      );
      inserted = rows.length === 1;
    } catch (err) {
      // The user or group was deleted after the checks above.
      if (isForeignKeyViolation(err)) throw notFound('User or group not found');
      throw err;
    }
    const row = await findMembership(ctx.pool, userId, groupId);
    return {
      status: inserted ? 201 : 200,
      body: membershipJson(row),
      audit: { targetType: 'group', targetId: String(groupId), details: { user_id: userId } },
    };
  },

  /**
   * 404 when the user is not a member (or the user or group does not exist).
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async revokeMembership(ctx) {
    const [group, user] = await Promise.all([
      resolveGroup(ctx.pool, ctx.params.groupId),
      resolveUser(ctx.pool, ctx.params.userId, { personOnly: true }),
    ]);
    const groupId = Number(group.id);
    const userId = String(user.id);
    const { rowCount } = await ctx.pool.query(
      'DELETE FROM user_groups WHERE user_id = $1 AND group_id = $2',
      [userId, groupId],
    );
    if (!rowCount) throw notFound('Membership not found');
    return {
      status: 204,
      audit: { targetType: 'group', targetId: String(groupId), details: { user_id: userId } },
    };
  },
};
