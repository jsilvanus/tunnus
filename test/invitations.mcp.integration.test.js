import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clientOperations } from '../src/client/operations.js';
import { loadSpec } from '../src/admin/spec.js';
import { entryHash } from '../src/mcp/entries.js';
import { getDbMcpState, stageDbMcpAction } from '../src/mcp/dbState.js';
import { runDbMcpSelection } from '../src/mcp/commitRun.js';
import { createInvitation } from '../src/invitations.js';
import { startAdmin } from './helpers/admin.js';

/**
 * A staged invitation (MCP `createInvitation`) runs from the changes page as the signed-in person,
 * under the invitations rules. The link is in the run result only; not in the stored change, the
 * audit log, or an answer.
 */

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
const spec = loadSpec();
const opsById = new Map(clientOperations(spec).map((o) => [o.operationId, o]));

beforeAll(async () => {
  t = await startAdmin({
    schema: 'tunnus_invite_mcp_it',
    hostname: 'localhost',
    env: {
      PASSKEYS_ENABLED: 'true',
      PASSKEY_RP_ID: 'localhost',
      INVITES_ENABLED: 'true',
      INVITE_GROUPS: 'leaders',
    },
  });
  await t.pool.query(
    "INSERT INTO groups (name, description, invitable) VALUES ('leaders', 'leaders', false), ('rota', 'rota', true)",
  );
});

afterAll(async () => {
  await t?.close();
});

const gidOf = async (/** @type {string} */ name) =>
  Number((await t.pool.query('SELECT id FROM groups WHERE name = $1', [name])).rows[0].id);

let seq = 0;
/** @param {string[]} names */
async function person(names = []) {
  const { rows } = await t.pool.query(
    'INSERT INTO users (email, display_name, last_email_verified_at) VALUES ($1, $2, now()) RETURNING id',
    [`mcp-leader-${++seq}@example.org`, `Mcp Leader ${seq}`],
  );
  const id = /** @type {string} */ (rows[0].id);
  for (const name of names) {
    await t.pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)', [
      id,
      await gidOf(name),
    ]);
  }
  return id;
}

/** @param {string} userId @param {string} staffer */
async function stage(userId, staffer = userId) {
  const body = { purpose: 'Rota helpers', groupIds: [await gidOf('rota')], maxUses: 1, days: 7 };
  const res = await stageDbMcpAction(t.pool, {
    userId,
    action: {
      operationId: 'createInvitation',
      command: 'invitations create',
      summary: 'Create an invitation',
      method: 'post',
      path: '/invitations',
      params: {},
      body,
    },
    actor: { userId: staffer },
  });
  if (!res.ok) throw new Error(`stage failed: ${res.reason}`);
  return res.staged;
}

/** @param {any} staged @param {string} userId @param {string} actorUserId */
function run(staged, userId, actorUserId = userId) {
  return runDbMcpSelection(t.pool, {
    userId,
    selections: [{ id: staged.id, hash: entryHash(staged) }],
    spec,
    callApi: async (/** @type {any} */ op, /** @type {any} */ args) => {
      // The check reads a group that exists; nothing else may reach the admin API.
      if (op.operationId === 'getGroup') {
        return { status: 200, body: { id: args.params.groupId, name: 'rota', invitable: true } };
      }
      throw new Error('a staged invitation never calls the admin API');
    },
    opsById,
    actorUserId,
    createInvite: async (/** @type {string} */ uid, /** @type {any} */ body) => {
      const made = await createInvitation({ pool: t.pool, config: t.config }, uid, {
        purpose: body.purpose,
        groupIds: body.groupIds,
        maxUses: body.maxUses,
        days: body.days,
        ip: null,
      });
      return { url: `${t.issuer}/invite/${made.token}`, groups: made.groups };
    },
  });
}

const countInvitations = async (/** @type {string} */ inviter) =>
  Number(
    (
      await t.pool.query('SELECT count(*)::int AS n FROM invitations WHERE inviter_id = $1', [
        inviter,
      ])
    ).rows[0].n,
  );

describe('staged invitations', () => {
  it('a leader who runs it makes one invitation and gets the link only in the result', async () => {
    const leader = await person(['leaders', 'rota']);
    const staged = await stage(leader);
    const result = await run(staged, leader);
    expect(result.status, JSON.stringify(result.failed ?? result.checks)).toBe('ran');
    expect(result.executed.map((e) => e.id)).toEqual([staged.id]);
    expect(result.links).toHaveLength(1);
    expect(result.links[0].url).toMatch(new RegExp(`^${t.issuer}/invite/`));
    expect(await countInvitations(leader)).toBe(1);
    const state = await getDbMcpState(t.pool, leader);
    expect(state.commitList).toHaveLength(0);
  });

  it('running it twice does not make a second invitation', async () => {
    const leader = await person(['leaders', 'rota']);
    const staged = await stage(leader);
    await run(staged, leader);
    const again = await run(staged, leader);
    expect(again.status).toBe('changed');
    expect(again.links).toEqual([]);
    expect(await countInvitations(leader)).toBe(1);
  });

  it('refuses a person who may not invite, also an admin without the leader group', async () => {
    const plain = await person(['rota']);
    const staged = await stage(plain);
    const result = await run(staged, plain);
    expect(result.status).toBe('failed');
    expect(result.failed?.error).toBe('You may not invite people');
    expect(result.links).toEqual([]);
    expect(await countInvitations(plain)).toBe(0);

    // The admin who staged it has no leader group here: refused the same way.
    const admin = /** @type {string} */ (t.adminId);
    const adminStaged = await stage(admin);
    const adminResult = await run(adminStaged, admin);
    expect(adminResult.status).toBe('failed');
    expect(adminResult.failed?.error).toBe('You may not invite people');
    expect(await countInvitations(admin)).toBe(0);
  });

  it('a request staged by one person cannot be run by another', async () => {
    const owner = await person(['leaders', 'rota']);
    const other = await person(['leaders', 'rota']);
    // Put a request by `owner` on `other`'s list, then let `other` try to run it.
    const staged = await stage(other, owner);
    const result = await run(staged, other, other);
    expect(result.status).toBe('failed');
    expect(result.failed?.error).toBe('Only the person who staged this invitation can run it');
    expect(result.links).toEqual([]);
    expect(await countInvitations(other)).toBe(0);
  });

  it('never writes the link to the audit log or the stored change', async () => {
    const leader = await person(['leaders', 'rota']);
    const staged = await stage(leader);
    const result = await run(staged, leader);
    const token = new URL(result.links[0].url).pathname.split('/').pop();
    const { rows } = await t.pool.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE details::text LIKE '%' || $1 || '%'",
      [token],
    );
    expect(rows[0].n).toBe(0);
    const stored = await t.pool.query('SELECT commit_list FROM mcp_state WHERE user_id = $1', [
      leader,
    ]);
    expect(JSON.stringify(stored.rows[0].commit_list)).not.toContain(token);
  });

  it('keeps the staged request free of the link and of names', async () => {
    const leader = await person(['leaders', 'rota']);
    const staged = await stage(leader);
    expect(JSON.stringify(staged)).not.toMatch(/\/invite\//);
    expect(staged.body).toEqual({
      purpose: 'Rota helpers',
      groupIds: [await gidOf('rota')],
      maxUses: 1,
      days: 7,
    });
  });
});
