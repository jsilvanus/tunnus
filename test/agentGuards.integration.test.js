import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createUser } from '../src/accounts.js';
import { createAgent } from '../src/agents.js';
import { createAdminToken } from '../src/adminTokens.js';
import { AGENT_ACCOUNT_CODE } from '../src/agentRules.js';
import { migrate } from '../src/db.js';
import { ensureMcpIdentitySubject, ensureMcpIdentitySubjectForOwner } from '../src/mcp/identity.js';
import { browser, startTunnus } from './helpers/harness.js';

/**
 * Agents never hold user groups or admin tokens (docs/agent-accounts-plan.md, phase 6). Covers the
 * database guard (migration 023), the service-level refusals that run before it, and the
 * administrator's account page, which may not add an agent to a group.
 */

/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let t;

beforeAll(async () => {
  t = await startTunnus({
    schema: 'tunnus_agent_guards_test',
    env: { AGENTS_ENABLED: 'true', AGENT_DEFAULT_DAYS: '90' },
  });
});
afterAll(async () => {
  vi.restoreAllMocks();
  await t?.close();
});

/** @param {string} email @param {string[]} [groups] */
async function person(email, groups = []) {
  const id = await createUser(t.pool, email, [], email.split('@')[0]);
  for (const name of groups) {
    await t.pool.query('INSERT INTO groups (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [
      name,
    ]);
    await t.pool.query(
      'INSERT INTO user_groups (user_id, group_id) SELECT $1, id FROM groups WHERE name = $2',
      [id, name],
    );
  }
  return { id, email };
}

/** @param {{ id: string }} owner @param {string} name */
async function agentOf(owner, name) {
  const made = await createAgent({ pool: t.pool, config: t.config }, owner.id, name, {});
  return made.id;
}

/** @param {() => Promise<unknown>} fn */
async function caught(fn) {
  try {
    await fn();
  } catch (err) {
    return /** @type {{ code?: string, message?: string }} */ (err);
  }
  throw new Error('expected an error');
}

describe('database guard (migration 023)', () => {
  it('refuses a user group for an agent with SQLSTATE 23514 and the message agent_account', async () => {
    const owner = await person('guard.owner@example.org');
    const agent = await agentOf(owner, 'Guarded');
    await t.pool.query(
      "INSERT INTO groups (name) VALUES ('guard-group') ON CONFLICT (name) DO NOTHING",
    );
    const err = await caught(() =>
      t.pool.query(
        "INSERT INTO user_groups (user_id, group_id) SELECT $1, id FROM groups WHERE name = 'guard-group'",
        [agent],
      ),
    );
    expect(err.code).toBe('23514');
    expect(err.message).toBe(AGENT_ACCOUNT_CODE);
  });

  it('refuses moving a user group row onto an agent', async () => {
    const owner = await person('move.owner@example.org', ['move-group']);
    const agent = await agentOf(owner, 'Move target');
    const err = await caught(() =>
      t.pool.query(
        "UPDATE user_groups SET user_id = $1 WHERE user_id = $2 AND group_id = (SELECT id FROM groups WHERE name = 'move-group')",
        [agent, owner.id],
      ),
    );
    expect(err.message).toBe(AGENT_ACCOUNT_CODE);
  });

  it('refuses an admin token for an agent, and an update that moves one onto an agent', async () => {
    const owner = await person('token.owner@example.org');
    const agent = await agentOf(owner, 'Token target');
    const insert = await caught(() =>
      t.pool.query(
        `INSERT INTO admin_tokens (user_id, token_hash, label, expires_at)
         VALUES ($1, 'hash-agent-guard', 'x', now() + interval '1 day')`,
        [agent],
      ),
    );
    expect(insert.code).toBe('23514');
    expect(insert.message).toBe(AGENT_ACCOUNT_CODE);

    const personToken = await createAdminToken(t.pool, { userId: owner.id, label: 'person' });
    const move = await caught(() =>
      t.pool.query('UPDATE admin_tokens SET user_id = $1 WHERE id = $2', [
        agent,
        personToken.row.id,
      ]),
    );
    expect(move.message).toBe(AGENT_ACCOUNT_CODE);
  });

  it('still allows people: groups and admin tokens for a person work', async () => {
    const p = await person('still.person@example.org', ['still-group']);
    const count = await t.pool.query(
      'SELECT count(*)::int AS n FROM user_groups WHERE user_id = $1',
      [p.id],
    );
    expect(count.rows[0].n).toBe(1);
    const token = await createAdminToken(t.pool, { userId: p.id, label: 'still' });
    expect(token.row.user_id).toBe(p.id);
  });

  it('re-running the migrations keeps the guard in place', async () => {
    await migrate(t.pool);
    const { rows } = await t.pool.query(
      `SELECT t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())
          AND t.tgname IN ('user_groups_refuse_agent', 'admin_tokens_refuse_agent')
        ORDER BY t.tgname`,
    );
    expect(rows.map((r) => r.tgname)).toEqual([
      'admin_tokens_refuse_agent',
      'user_groups_refuse_agent',
    ]);
    const owner = await person('rerun.owner@example.org');
    const agent = await agentOf(owner, 'After rerun');
    const err = await caught(() =>
      t.pool.query(
        "INSERT INTO user_groups (user_id, group_id) SELECT $1, id FROM groups WHERE name = 'still-group'",
        [agent],
      ),
    );
    expect(err.message).toBe(AGENT_ACCOUNT_CODE);
  });
});

describe('service-level refusals before the database guard', () => {
  it('createAdminToken refuses an agent with AgentAccountError', async () => {
    const owner = await person('svc.owner@example.org');
    const agent = await agentOf(owner, 'Service token target');
    const err = await caught(() => createAdminToken(t.pool, { userId: agent, label: 'x' }));
    expect(err.message).toBe('Agents hold no admin token');
    expect(/** @type {any} */ (err).code).toBe(AGENT_ACCOUNT_CODE);
  });

  it('an identity subject is never linked to an agent, by either function', async () => {
    const owner = await person('identity.owner@example.org');
    const agent = await agentOf(owner, 'Identity target');
    const scope = {
      ownerUserId: owner.id,
      authKind: /** @type {const} */ ('oauth'),
      authClientKey: 'k',
    };
    const a = await caught(() => ensureMcpIdentitySubject(t.pool, scope, agent));
    expect(/** @type {any} */ (a).code).toBe(AGENT_ACCOUNT_CODE);
    const b = await caught(() =>
      ensureMcpIdentitySubjectForOwner(t.pool, { ownerUserId: owner.id, userId: agent }),
    );
    expect(/** @type {any} */ (b).code).toBe(AGENT_ACCOUNT_CODE);

    const linked = await ensureMcpIdentitySubjectForOwner(t.pool, {
      ownerUserId: owner.id,
      userId: owner.id,
    });
    expect(linked.tunnus_user_id).toBe(owner.id);
  });
});

describe('the administrator account page', () => {
  /** @param {string} email */
  async function signInAs(email) {
    const b = browser('en');
    const before = t.mails.length;
    await b.post(`${t.issuer}/account/login`, { email });
    await vi.waitFor(() => expect(t.mails.length).toBeGreaterThan(before));
    await b.post(`${t.issuer}/account/login/code`, {
      code: /** @type {any} */ (t.mails.at(-1)).code,
    });
    return b;
  }

  it('refuses to add an agent to a group, and searching does not select an agent', async () => {
    const admin = await person('page.admin@example.org', ['admin']);
    const owner = await person('page.owner@example.org');
    const agent = await agentOf(owner, 'Page target');
    const b = await signInAs(admin.email);

    const page = await b.go(`${t.issuer}/account?user_search=${encodeURIComponent(owner.email)}`);
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)?.[1] ?? '';
    expect(csrf).not.toBe('');

    const grant = await b.post(`${t.issuer}/account/admin/groups/add`, {
      csrf,
      userId: agent,
      groupName: 'editors',
      userSearch: 'x',
    });
    expect(decodeURIComponent(grant.finalUrl)).toContain(
      'An agent account cannot be added to a group',
    );
    const { rows } = await t.pool.query(
      'SELECT count(*)::int AS n FROM user_groups WHERE user_id = $1',
      [agent],
    );
    expect(rows[0].n).toBe(0);

    // Positive control: a person found by the same search shows up; the agent never does.
    const personPage = await b.go(
      `${t.issuer}/account?user_search=${encodeURIComponent(owner.email)}`,
    );
    expect(personPage.body).toContain(owner.id);
    const agentPage = await b.go(`${t.issuer}/account?user_search=Page%20target`);
    expect(agentPage.body).not.toContain(agent);
  });
});
