import { displayNameFromEmail } from './displayName.js';
import { reservedGroupNameError } from './reservedGroups.js';
import { enqueueUserDeleted } from './subjects/events.js';
import { agentAddressOf, isGroupAllowedForAgents, isReservedAgentEmail } from './agentRules.js';
import { clientAcceptsAgents, requestedResources } from './oidc/agentAccess.js';

/**
 * Check whether a user account is active at the given time.
 * An account is active if status is 'active', activates_at (if set) is <= now,
 * and disables_at (if set) is > now.
 * @param {Record<string, any> | undefined | null} user
 * @param {Date | number | string} [now]
 * @returns {boolean}
 */
export function isAccountActive(user, now = new Date()) {
  if (!user || user.status !== 'active') return false;
  const t = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (user.activates_at && new Date(user.activates_at).getTime() > t) return false;
  if (user.disables_at && new Date(user.disables_at).getTime() <= t) return false;
  return true;
}

/**
 * Whether a loaded account may sign in or keep a token. A person needs an active account. An agent
 * needs its own account and its owner's account to be active. `owner.active` is worked out in
 * loadUser, so both checks use the same rule (isAccountActive).
 * @param {Record<string, any> | undefined | null} user a loadUser result
 * @param {Date | number | string} [now]
 * @returns {boolean}
 */
export function isAccountUsable(user, now = new Date()) {
  if (!isAccountActive(user, now)) return false;
  if (user?.account_type !== 'agent') return true;
  return user.owner?.active === true;
}

/**
 * The group closure SQL: `all_group_edges` (implications, transitively) and `user_effective_groups`
 * for the user in $1. Same closure as USER_SELECT in src/admin/serialize.js.
 */
export const GROUP_CLOSURE_SQL = `WITH RECURSIVE all_group_edges AS (
       SELECT source_group_id, implied_group_id FROM group_implications
       UNION
       SELECT age.source_group_id, gi.implied_group_id
         FROM all_group_edges age
         JOIN group_implications gi ON gi.source_group_id = age.implied_group_id
     ),
     user_effective_groups AS (
       SELECT ug.user_id, ug.group_id FROM user_groups ug WHERE ug.user_id = $1
       UNION
       SELECT ug.user_id, age.implied_group_id AS group_id
         FROM user_groups ug
         JOIN all_group_edges age ON age.source_group_id = ug.group_id
        WHERE ug.user_id = $1
     )`;

/**
 * @typedef {import('pg').Pool | import('pg').PoolClient} Queryable
 */

/**
 * The groups a person holds, implied ones included (an owner's effective groups).
 * @param {Queryable} db
 * @param {string} userId
 * @returns {Promise<{ id: string, name: string, agents_allowed: boolean | null }[]>}
 */
export async function effectiveGroupsOf(db, userId) {
  const { rows } = await db.query(
    `${GROUP_CLOSURE_SQL}
     SELECT g.id, g.name, g.agents_allowed FROM groups g
      WHERE g.id IN (SELECT group_id FROM user_effective_groups)
      ORDER BY g.name`,
    [userId],
  );
  return rows;
}

/**
 * The groups an agent holds: the groups its owner picked for it, kept only when the owner still
 * holds them (implications count for the owner) and agents may hold them. Nothing implied by a
 * picked group is added. Names are sorted.
 * @param {Queryable} db
 * @param {string} agentId
 * @param {string} ownerId
 * @returns {Promise<string[]>}
 */
export async function loadAgentGroups(db, agentId, ownerId) {
  const { rows } = await db.query(
    `${GROUP_CLOSURE_SQL.replaceAll('$1', '$2')}
     SELECT g.name, g.agents_allowed FROM agent_groups ag
       JOIN groups g ON g.id = ag.group_id
      WHERE ag.agent_id = $1
        AND ag.group_id IN (SELECT group_id FROM user_effective_groups)
      ORDER BY g.name`,
    [agentId, ownerId],
  );
  return rows.filter((r) => isGroupAllowedForAgents(r.name, r.agents_allowed)).map((r) => r.name);
}

/**
 * The agent's groups as the identity page shows them: each group's description when it has one,
 * otherwise its name. Same rules as loadAgentGroups (only groups the owner holds, only groups an
 * agent may hold).
 * @param {import('pg').Pool} db
 * @param {string} agentId
 * @param {string} ownerId
 * @returns {Promise<string[]>}
 */
export async function loadAgentGroupLabels(db, agentId, ownerId) {
  const { rows } = await db.query(
    `${GROUP_CLOSURE_SQL.replaceAll('$1', '$2')}
     SELECT g.name, g.description, g.agents_allowed FROM agent_groups ag
       JOIN groups g ON g.id = ag.group_id
      WHERE ag.agent_id = $1
        AND ag.group_id IN (SELECT group_id FROM user_effective_groups)
      ORDER BY g.name`,
    [agentId, ownerId],
  );
  return rows
    .filter((r) => isGroupAllowedForAgents(r.name, r.agents_allowed))
    .map((r) =>
      typeof r.description === 'string' && r.description.trim() ? r.description.trim() : r.name,
    );
}

/** Columns loadUser reads for an agent's owner; removed from a person's result. */
const OWNER_COLUMNS = [
  'owner_id',
  'owner_name',
  'owner_status',
  'owner_activates_at',
  'owner_disables_at',
  'owner_user_id',
];

/**
 * Load an account with its groups. For a person the row is as before. An agent also gets
 * `groups` (see loadAgentGroups) and `owner: { id, name, active }`, where `active` is
 * isAccountActive for the owner's account.
 * @param {Queryable} pool
 * @param {string} id
 */
export async function loadUser(pool, id) {
  const { rows } = await pool.query(
    `${GROUP_CLOSURE_SQL}
     SELECT u.id, u.email, u.display_name, u.title, u.phone_number,
            u.profile_photo_id, u.profile_photo_mime, u.profile_photo_updated_at, u.status,
            u.activates_at, u.disables_at, u.disabled_at, u.account_type, u.owner_user_id,
            u.joined_by_invite, u.pending_approval, u.is_admin,
            o.id AS owner_id, o.display_name AS owner_name, o.status AS owner_status,
            o.activates_at AS owner_activates_at, o.disables_at AS owner_disables_at,
            COALESCE(array_agg(DISTINCT g.name ORDER BY g.name) FILTER (WHERE g.name IS NOT NULL), '{}') AS groups
       FROM users u
       LEFT JOIN users o ON o.id = u.owner_user_id
       LEFT JOIN user_effective_groups ueg ON ueg.user_id = u.id
       LEFT JOIN groups g ON g.id = ueg.group_id
      WHERE u.id = $1 GROUP BY u.id, o.id`,
    [id],
  );
  const row = rows[0];
  if (!row) return undefined;
  const user = { ...row };
  for (const key of OWNER_COLUMNS) delete user[key];
  if (row.account_type !== 'agent') return user;
  const owner = row.owner_id
    ? {
        id: row.owner_id,
        name: row.owner_name,
        active: isAccountActive({
          status: row.owner_status,
          activates_at: row.owner_activates_at,
          disables_at: row.owner_disables_at,
        }),
      }
    : null;
  return {
    ...user,
    owner,
    groups: await loadAgentGroups(pool, row.id, row.owner_user_id),
  };
}

/**
 * @param {import('pg').Pool} pool
 * @param {string} email
 */
export async function findUserByEmail(pool, email) {
  // Agents have placeholder addresses only; they never sign in by email.
  const { rows } = await pool.query(
    `SELECT id, status, title, phone_number, activates_at, disables_at, disabled_at,
            totp_secret_enc, totp_enabled_at, totp_locked_until, last_email_verified_at
       FROM users
      WHERE email = $1 AND account_type = 'person'`,
    [email.trim().toLowerCase()],
  );
  return rows[0];
}

/**
 * True when an agent holds this address (its confirmed one). Sign-in, sign-up and resend treat
 * such an address as unavailable: findUserByEmail ignores agents, so without this check the
 * sign-up branch would send a code and then fail on the unique constraint.
 * @param {Queryable} db
 * @param {string} email
 */
export async function isAgentAddress(db, email) {
  const { rows } = await db.query(
    `SELECT 1 FROM users WHERE email = $1 AND account_type = 'agent' LIMIT 1`,
    [email.trim().toLowerCase()],
  );
  return rows.length > 0;
}

/**
 * True when any account, person or agent, holds this address. Used before an agent's address is
 * requested, so that a taken address gets the same answer as a free one. The unique constraint on
 * users.email still decides at the moment of the change.
 * @param {Queryable} db
 * @param {string} email
 */
export async function isAddressTaken(db, email) {
  const { rows } = await db.query('SELECT 1 FROM users WHERE email = $1 LIMIT 1', [
    email.trim().toLowerCase(),
  ]);
  return rows.length > 0;
}

/**
 * Create a user, prefilling the display name from the email, and add them to the default groups.
 * Pass a client to run it inside the caller's transaction. The agent placeholder domain is refused.
 * @param {Queryable} db
 * @param {string} email
 * @param {string[]} defaultGroups
 * @param {string} [displayName]
 */
export async function createUser(db, email, defaultGroups, displayName) {
  const e = email.trim().toLowerCase();
  if (isReservedAgentEmail(e)) {
    throw Object.assign(new Error('email address is reserved'), { code: 'reserved_email' });
  }
  for (const name of defaultGroups) {
    const reserved = reservedGroupNameError(name);
    if (reserved) throw Object.assign(new Error(reserved), { code: 'reserved_group' });
  }
  const { rows } = await db.query(
    'INSERT INTO users (email, display_name) VALUES ($1, $2) RETURNING id',
    [e, displayName?.trim() || displayNameFromEmail(e)],
  );
  const id = rows[0].id;
  for (const name of defaultGroups) {
    await db.query(`INSERT INTO groups (name) VALUES ($1) ON CONFLICT (name) DO NOTHING`, [name]);
    await db.query(
      `INSERT INTO user_groups (user_id, group_id) SELECT $1, id FROM groups WHERE name = $2`,
      [id, name],
    );
  }
  return id;
}

/**
 * End every session, grant, authorization code, access token and refresh token of a user.
 * Every oidc-provider model tied to an account carries `accountId` at the top level of its payload.
 * @param {Queryable} db
 * @param {string} userId
 * @returns {Promise<number>} rows deleted
 */
export async function revokeUserSessions(db, userId) {
  const { rowCount } = await db.query(
    "DELETE FROM oidc_payloads WHERE payload->>'accountId' = $1",
    [userId],
  );
  return rowCount ?? 0;
}

/**
 * Delete a user: end their sessions, then delete the row. Group memberships and admin tokens
 * go with the row (ON DELETE CASCADE). The admin API and the inactivity cleanup both use it.
 * When the row is deleted, a `user.deleted` event is queued for subscribed services in the same
 * transaction (see src/subjects/events.js). Callers run inside a transaction, or accept that the
 * delete and the queued event commit together.
 *
 * A person's agents go first, one by one, so that each one gets its own `user.deleted` event with
 * the same reason. A plain cascade would skip the events.
 * @param {Queryable} db
 * @param {string} userId
 * @param {{ reason?: 'admin' | 'inactive' }} [options] why the account goes; sent to subscribers
 * @returns {Promise<number>} rows deleted (0 or 1; the agents are not counted)
 */
export async function deleteUserAccount(db, userId, { reason = 'admin' } = {}) {
  const { rows: agents } = await db.query(
    `SELECT id FROM users WHERE owner_user_id = $1 AND account_type = 'agent' ORDER BY id`,
    [userId],
  );
  for (const agent of agents) {
    await deleteUserAccount(db, agent.id, { reason });
  }
  await revokeUserSessions(db, userId);
  const { rowCount } = await db.query('DELETE FROM users WHERE id = $1', [userId]);
  if (rowCount === 1) await enqueueUserDeleted(db, userId, reason);
  return rowCount ?? 0;
}

/**
 * Create the configured default groups if they do not exist yet. Idempotent.
 * @param {import('pg').Pool} pool
 * @param {string[]} names
 */
export async function ensureDefaultGroups(pool, names) {
  for (const name of names) {
    const reserved = reservedGroupNameError(name);
    if (reserved) throw new Error(`default group: ${reserved}`);
    await pool.query('INSERT INTO groups (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name]);
  }
}

/**
 * True for ephemeral anonymous subjects (`anon:<id>`).
 * @param {unknown} id
 * @returns {boolean}
 */
export function isAnonymousAccountId(id) {
  return typeof id === 'string' && id.startsWith('anon:');
}

/**
 * The claims of an agent. No phone or picture, and no email unless the agent has confirmed its own
 * address (agentAddressOf) and the scope asks for it: an application that links accounts by email
 * must not take an agent for its owner. `name` and the owner's name appear only with the
 * profile scope. `groups` is added by the caller like for people.
 * @param {Record<string, any>} user a loadUser result for an agent
 * @param {unknown} scope
 */
function agentClaims(user, scope) {
  const scopes = new Set(String(scope ?? '').split(' '));
  const profile = scopes.has('profile');
  // Only the agent's own confirmed address, and only with the email scope. Never the owner's.
  const address = scopes.has('email') ? agentAddressOf(user) : null;
  return {
    sub: user.id,
    account_type: 'agent',
    agent_owner: profile ? { sub: user.owner.id, name: user.owner.name } : { sub: user.owner.id },
    name: profile ? `${user.display_name} (agent)` : undefined,
    ...(address ? { email: address, email_verified: true } : {}),
    groups: user.groups,
  };
}

/**
 * Account lookup for oidc-provider's findAccount. An agent is found only when the feature is on
 * (`options.agentsEnabled`, from config.agents.enabled), its own and its owner's accounts are
 * active (isAccountUsable), and the client in the context accepts agents (clientAcceptsAgents).
 *
 * Every oidc-provider call site (checked against node_modules/oidc-provider 9.13.3):
 * - authorization `loadAccount` (session.js): the session's account, with `ctx.oidc.client` set.
 *   Undefined means no account, so the interaction runs; the login policy in provider.js
 *   refuses the agent there (access_denied for prompt=none, a refusal page otherwise).
 * - code exchange `validateAccount` (grant_common.js, called by authorization_code.js): the
 *   code's account, with the client set and the code as `source`. Undefined is invalid_grant.
 * - refresh `validateAccount` (refresh_token.js): the refresh token's account, with the client
 *   set and the token as `source`. Undefined is invalid_grant. This is how an existing refresh
 *   token stops working when its client stops accepting agents.
 * - userinfo `loadAccessTokenAccount` (shared/access_token.js): the access token's account, after
 *   loadAccessTokenClient. Undefined is invalid_token.
 * - JWT customizer (provider.js) when `ctx.oidc.entities.Account` is not set: the token's account,
 *   with the client set and the token as `source`. Undefined means the token gets no agent or
 *   group claims; the grant has already passed the checks above.
 * - session end, logout and back-channel logout: no findAccount call. They use the session and
 *   the stored sessions, not an account lookup.
 *
 * With no client in the context an agent is not found: nothing in oidc-provider calls it that way,
 * and a caller that does should not get an agent's claims.
 *
 * @param {import('pg').Pool} pool
 * @param {string} [issuer]
 * @param {{ agentsEnabled?: boolean, agentResourceUrls?: string[], agentBlockedResourceUrls?: string[] }} [options]
 */
export function createFindAccount(
  pool,
  issuer = '',
  { agentsEnabled = false, agentResourceUrls = [], agentBlockedResourceUrls = [] } = {},
) {
  return async (
    /** @type {any} */ ctx,
    /** @type {string} */ id,
    /** @type {Record<string, any> | undefined} */ source = undefined,
  ) => {
    if (isAnonymousAccountId(id)) {
      return {
        accountId: id,
        /** @returns {Promise<{ sub: string } & Record<string, any>>} */
        async claims() {
          return { sub: id };
        },
      };
    }
    const user = await loadUser(pool, id);
    if (!user || !isAccountUsable(user)) return undefined;
    if (user.account_type === 'agent') {
      if (!agentsEnabled) return undefined;
      const client = ctx?.oidc?.client;
      const accepts = clientAcceptsAgents({
        client,
        resources: requestedResources({ params: ctx?.oidc?.params, sources: [source] }),
        agents: {
          enabled: agentsEnabled,
          resourceUrls: agentResourceUrls,
          blockedResourceUrls: agentBlockedResourceUrls,
        },
      });
      if (!accepts) return undefined;
    }
    return {
      accountId: id,
      /**
       * @param {unknown} [_use]
       * @param {unknown} [scope]
       * @returns {Promise<{ sub: string } & Record<string, any>>}
       */
      async claims(_use, scope) {
        if (user.account_type === 'agent') return agentClaims(user, scope);
        // A person without an address has no email claims at all (not null): docs/invitations-plan.md.
        const address = user.email ? { email: user.email, email_verified: true } : {};
        return {
          sub: id,
          ...address,
          name: user.display_name,
          picture:
            issuer && user.profile_photo_id && user.profile_photo_mime
              ? `${String(issuer).replace(/\/+$/, '')}/profile-photo/${user.profile_photo_id}`
              : undefined,
          title: user.title,
          phone_number: user.phone_number,
          phone_number_verified: false,
          groups: user.groups,
        };
      },
    };
  };
}
