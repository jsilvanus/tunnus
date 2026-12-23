import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUser, loadUser } from '../src/accounts.js';
import { createAgent, resumeAgent } from '../src/agents.js';
import { audit } from '../src/audit.js';
import { deleteInactiveUsers } from '../src/jobs/cleanup.js';
import { ADMIN_EMAIL, startAdmin } from './helpers/admin.js';
import { POST_LOGOUT, REDIRECT } from './helpers/harness.js';

/**
 * Agents through the admin API (docs/agent-accounts-plan.md, phase 6): filters, what an agent
 * looks like in the User schema, the 409 `agent_account` refusals, agents_allowed on groups, and
 * the order of back-channel logout against revocation.
 */

const BC_URI = 'https://bc.example.org/logout';
const RP = {
  client_id: 'rp',
  client_secret: 'rp-secret',
  redirect_uris: [REDIRECT],
  post_logout_redirect_uris: [POST_LOGOUT],
  token_endpoint_auth_method: 'client_secret_post',
  grant_types: ['authorization_code', 'refresh_token'],
  first_party: true,
  always_include_groups: true,
};
/** A relying party with a back-channel logout URI, so logouts are sent to it. */
const BC = { ...RP, client_id: 'bc', client_secret: 'bc-secret', backchannel_logout_uri: BC_URI };

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {typeof fetch} */
let realFetch;

beforeAll(async () => {
  realFetch = globalThis.fetch;
  t = await startAdmin({
    schema: 'tunnus_agent_admin_test',
    env: {
      AGENTS_ENABLED: 'true',
      AGENT_DEFAULT_DAYS: '90',
      METRICS_BEARER_TOKEN: 'agent-metrics-token',
    },
    clients: [RP, BC],
  });
});
afterAll(async () => {
  vi.restoreAllMocks();
  await t?.close();
});

/**
 * Log every back-channel logout that goes to BC_URI. `sessionsAtSend` is how many oidc rows the
 * account still had when the logout went out, so the tests can prove the order.
 * @type {{ sub: string, sessionsAtSend: number }[]}
 */
let logouts = [];

beforeEach(() => {
  logouts = [];
  vi.restoreAllMocks();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url) !== BC_URI) return realFetch(url, init);
    const token = new URLSearchParams(String(init?.body ?? '')).get('logout_token') ?? '';
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    const { rows } = await t.pool.query(
      "SELECT count(*)::int AS n FROM oidc_payloads WHERE payload->>'accountId' = $1",
      [payload.sub],
    );
    logouts.push({ sub: payload.sub, sessionsAtSend: rows[0].n });
    return new Response('', { status: 200 });
  });
});

/** @param {string} email @param {string[]} [groups] */
async function person(email, groups = []) {
  const id = await createUser(t.pool, email, [], email.split('@')[0]);
  for (const name of groups) await addGroup(id, name);
  return { id, email };
}

/** @param {string} name */
async function groupRow(name) {
  await t.pool.query('INSERT INTO groups (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name]);
  return (await t.pool.query('SELECT id FROM groups WHERE name = $1', [name])).rows[0];
}

/** @param {string} userId @param {string} name */
async function addGroup(userId, name) {
  const g = await groupRow(name);
  await t.pool.query(
    'INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [userId, g.id],
  );
}

/** @param {string} userId */
const lockOf = async (userId) =>
  (await t.pool.query('SELECT admin_locked FROM users WHERE id = $1', [userId])).rows[0]
    .admin_locked;

/** @param {{ id: string }} owner @param {string} name @param {string[]} [groups] */
async function agentOf(owner, name, groups = []) {
  const made = await createAgent({ pool: t.pool, config: t.config }, owner.id, name, { groups });
  return { id: made.id, name };
}

/**
 * A session row (an oidc grant) of a user with a client that has back-channel logout.
 * @param {string} userId
 */
async function fakeSession(userId) {
  await t.pool.query(
    `INSERT INTO oidc_payloads (type, id, payload, expires_at)
     VALUES ('Grant', $1, $2, now() + interval '1 day')`,
    [randomUUID(), JSON.stringify({ accountId: userId, clientId: 'bc', grantId: randomUUID() })],
  );
}

/** @param {string} userId */
const sessionCount = async (userId) =>
  (
    await t.pool.query(
      "SELECT count(*)::int AS n FROM oidc_payloads WHERE payload->>'accountId' = $1",
      [userId],
    )
  ).rows[0].n;

/** @param {string} method @param {string} path @param {any} [body] */
const api = (method, path, body) => t.api(method, path, body === undefined ? {} : { body });

describe('the User schema for agents', () => {
  it('shows the type and the owner, and never the placeholder address', async () => {
    const owner = await person('schema.owner@example.org');
    const agent = await agentOf(owner, 'Calendar helper', []);

    const res = await api('GET', `/users/${agent.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: agent.id,
      account_type: 'agent',
      owner: { id: owner.id, name: 'schema.owner' },
      email: null,
      status: 'active',
      is_admin: false,
    });
    expect(JSON.stringify(res.body)).not.toContain('@agents.invalid');

    const person_ = await api('GET', `/users/${owner.id}`);
    expect(person_.body).toMatchObject({
      account_type: 'person',
      owner: null,
      email: 'schema.owner@example.org',
    });
  });

  it('shows a confirmed agent address, and still never the placeholder', async () => {
    const owner = await person('address.owner@example.org');
    const agent = await agentOf(owner, 'Mail bot', []);
    expect((await api('GET', `/users/${agent.id}`)).body.email).toBeNull();

    await t.pool.query('UPDATE users SET email = $2 WHERE id = $1', [agent.id, 'bot@example.net']);
    expect((await api('GET', `/users/${agent.id}`)).body.email).toBe('bot@example.net');
  });
});

describe('listing users', () => {
  it('lists people by default, agents with account_type=agent, both with all', async () => {
    const owner = await person('filter.owner@example.org');
    const agent = await agentOf(owner, 'Filter agent');
    /** @param {string} query */
    const ids = async (query) =>
      (await api('GET', `/users?limit=200${query}`)).body.items.map((/** @type {any} */ u) => u.id);

    expect(await ids('')).toContain(owner.id);
    expect(await ids('')).not.toContain(agent.id);
    expect(await ids('&account_type=person')).not.toContain(agent.id);
    expect(await ids('&account_type=agent')).toContain(agent.id);
    expect(await ids('&account_type=agent')).not.toContain(owner.id);
    expect(await ids('&account_type=all')).toEqual(expect.arrayContaining([owner.id, agent.id]));
  });

  it('filters agents by owner, and the count and paging follow the filter', async () => {
    const owner = await person('owner.filter@example.org');
    const other = await person('other.filter@example.org');
    const a = await agentOf(owner, 'Owned one');
    const b = await agentOf(owner, 'Owned two');
    await agentOf(other, 'Not yours');

    const res = await api('GET', `/users?account_type=agent&owner=${owner.id}&limit=1`);
    expect(res.body.items).toHaveLength(1);
    expect([a.id, b.id]).toContain(res.body.items[0].id);
    expect(res.body.next_cursor).not.toBeNull();
    const next = await api(
      'GET',
      `/users?account_type=agent&owner=${owner.id}&limit=1&cursor=${encodeURIComponent(res.body.next_cursor)}`,
    );
    expect(next.body.items).toHaveLength(1);
    expect(next.body.items[0].id).not.toBe(res.body.items[0].id);
    expect(next.body.next_cursor).toBeNull();
  });

  it('search never matches the placeholder address, even by its id', async () => {
    const owner = await person('search.owner@example.org');
    const agent = await agentOf(owner, 'Searchable agent');
    /** @param {string} q */
    const hit = async (q) =>
      (await api('GET', `/users?account_type=all&q=${encodeURIComponent(q)}`)).body.items.map(
        (/** @type {any} */ u) => u.id,
      );

    expect(await hit('Searchable agent')).toContain(agent.id);
    expect(await hit(agent.id)).not.toContain(agent.id);
    expect(await hit('agents.invalid')).toEqual([]);
    expect(await hit(`agent-${agent.id}`)).not.toContain(agent.id);
  });
});

describe('administering an agent', () => {
  it('an administrator disables and enables an agent; the owner cannot undo a lock', async () => {
    const owner = await person('lock.owner@example.org');
    const agent = await agentOf(owner, 'Locked bot');

    const off = await api('PATCH', `/users/${agent.id}`, { status: 'disabled' });
    expect(off.status).toBe(200);
    expect(off.body.status).toBe('disabled');
    expect(await lockOf(agent.id)).toBe(true);
    await expect(resumeAgent({ pool: t.pool }, owner.id, agent.id)).rejects.toMatchObject({
      status: 403,
      code: 'admin_locked',
    });

    const on = await api('PATCH', `/users/${agent.id}`, { status: 'active' });
    expect(on.status).toBe(200);
    expect(await lockOf(agent.id)).toBe(false);
  });

  it('an administrator deletes an agent, and the agent row goes', async () => {
    const owner = await person('delete.owner@example.org');
    const agent = await agentOf(owner, 'Doomed bot');
    const res = await api('DELETE', `/users/${agent.id}`);
    expect(res.status).toBe(204);
    expect(await loadUser(t.pool, agent.id)).toBeUndefined();
    expect(await loadUser(t.pool, owner.id)).toBeDefined();
  });

  it('creating an agent through the admin API is refused with 409 agent_account', async () => {
    const res = await api('POST', '/users', {
      email: 'would.be.agent@example.org',
      account_type: 'agent',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('agent_account');
    const { rows } = await t.pool.query('SELECT 1 FROM users WHERE email = $1', [
      'would.be.agent@example.org',
    ]);
    expect(rows).toHaveLength(0);

    // The placeholder domain stays refused for people as well.
    const placeholder = await api('POST', '/users', { email: `agent-x@agents.invalid` });
    expect(placeholder.status).toBe(400);
  });

  it('an agent cannot be given a person right, by any admin route', async () => {
    const owner = await person('rights.owner@example.org');
    const agent = await agentOf(owner, 'No rights bot');
    const editors = await groupRow('editors');

    const grant = await api('PUT', `/groups/${editors.id}/members/${agent.id}`);
    expect(grant.status).toBe(409);
    expect(grant.body.error.code).toBe('agent_account');

    const created = await api('POST', '/groups', {
      name: 'agent-made-group',
      members: [agent.id],
    });
    expect(created.status).toBe(409);
    expect(created.body.error.code).toBe('agent_account');
    const made = await t.pool.query("SELECT 1 FROM groups WHERE name = 'agent-made-group'");
    expect(made.rows).toHaveLength(0);

    const token = await api('POST', '/admin-tokens', { label: 'agent token', user_id: agent.id });
    expect(token.status).toBe(409);
    expect(token.body.error.code).toBe('agent_account');

    const admin = await api('PATCH', `/users/${agent.id}`, { is_admin: true });
    expect(admin.status).toBe(409);
    expect(admin.body.error.code).toBe('agent_account');

    const totp = await api('POST', `/users/${agent.id}/totp`);
    expect(totp.status).toBe(409);
    expect(totp.body.error.code).toBe('agent_account');

    const revoke = await api('DELETE', `/groups/${editors.id}/members/${agent.id}`);
    expect(revoke.status).toBe(409);

    const rows = await t.pool.query(
      'SELECT (SELECT count(*) FROM user_groups WHERE user_id = $1)::int AS groups, (SELECT count(*) FROM admin_tokens WHERE user_id = $1)::int AS tokens',
      [agent.id],
    );
    expect(rows.rows[0]).toEqual({ groups: 0, tokens: 0 });
  });
});

describe('agents_allowed on groups', () => {
  it('createGroup takes agents_allowed: true, false, or null (the name rule); admin never accepts agents', async () => {
    const yes = await api('POST', '/groups', { name: 'create-allowed', agents_allowed: true });
    expect(yes.status).toBe(201);
    expect(yes.body.agents_allowed).toBe(true);

    const no = await api('POST', '/groups', { name: 'create-refused', agents_allowed: false });
    expect(no.status).toBe(201);
    expect(no.body.agents_allowed).toBe(false);

    // No flag: the new group refuses agents. Only an explicit null leaves it to the name rule.
    const noFlag = await api('POST', '/groups', { name: 'create-no-flag' });
    expect(noFlag.status).toBe(201);
    expect(noFlag.body.agents_allowed).toBe(false);

    const byRule = await api('POST', '/groups', { name: 'create-by-rule', agents_allowed: null });
    expect(byRule.body.agents_allowed).toBeNull();

    const admin = await api('POST', '/groups', { name: 'admin', agents_allowed: true });
    expect(admin.status).toBe(400);
    const { rows } = await t.pool.query(
      "SELECT count(*)::int AS n FROM groups WHERE name = 'admin'",
    );
    expect(rows[0].n).toBe(0);
  });

  it('sets true, false and null, and the admin group never accepts agents', async () => {
    await groupRow('allowed-group');
    const set = await api('PATCH', '/groups/allowed-group', { agents_allowed: true });
    expect(set.status).toBe(200);
    expect(set.body.agents_allowed).toBe(true);

    const read = await api('GET', '/groups/allowed-group');
    expect(read.body.agents_allowed).toBe(true);

    const back = await api('PATCH', '/groups/allowed-group', { agents_allowed: null });
    expect(back.body.agents_allowed).toBeNull();

    await groupRow('admin');
    const admin = await api('PATCH', '/groups/admin', { agents_allowed: true });
    expect(admin.status).toBe(400);
  });

  it('when a group stops allowing agents, the agents holding it lose sessions with logout', async () => {
    const owner = await person('group.owner@example.org', ['shared-group']);
    await t.pool.query("UPDATE groups SET agents_allowed = true WHERE name = 'shared-group'");
    const agent = await agentOf(owner, 'Group bot', ['shared-group']);
    await fakeSession(agent.id);
    expect(await sessionCount(agent.id)).toBe(1);

    const res = await api('PATCH', '/groups/shared-group', { agents_allowed: false });
    expect(res.status).toBe(200);
    expect(logouts).toEqual([{ sub: agent.id, sessionsAtSend: 1 }]);
    expect(await sessionCount(agent.id)).toBe(0);

    // The pick stays, but it is no longer in effect.
    const { rows } = await t.pool.query(
      `SELECT count(*)::int AS n FROM agent_groups ag JOIN groups g ON g.id = ag.group_id
        WHERE ag.agent_id = $1 AND g.name = 'shared-group'`,
      [agent.id],
    );
    expect(rows[0].n).toBe(1);
    const agentRes = await api('GET', `/users/${agent.id}`);
    expect(agentRes.body.groups).not.toContain('shared-group');
  });

  it('a group that stays open to agents sends no logout', async () => {
    await groupRow('open-group');
    await t.pool.query("UPDATE groups SET agents_allowed = true WHERE name = 'open-group'");
    const owner = await person('open.owner@example.org', ['open-group']);
    const agent = await agentOf(owner, 'Open bot', ['open-group']);
    await fakeSession(agent.id);
    await api('PATCH', '/groups/open-group', { description: 'Still open' });
    expect(logouts).toEqual([]);
    expect(await sessionCount(agent.id)).toBe(1);
  });
});

describe('back-channel logout comes before revocation', () => {
  it('disabling a person sends the logout first, and revokes after it', async () => {
    const owner = await person('disable.person@example.org');
    const agent = await agentOf(owner, 'Disabled owner bot');
    await fakeSession(owner.id);
    await fakeSession(agent.id);

    const res = await api('PATCH', `/users/${owner.id}`, { status: 'disabled' });
    expect(res.status).toBe(200);
    expect(logouts).toEqual(
      expect.arrayContaining([
        { sub: owner.id, sessionsAtSend: 1 },
        { sub: agent.id, sessionsAtSend: 1 },
      ]),
    );
    expect(await sessionCount(owner.id)).toBe(0);
    expect(await sessionCount(agent.id)).toBe(0);
    expect((await loadUser(t.pool, agent.id)).status).toBe('active');
  });

  it('disabling an agent sends its logout first', async () => {
    const owner = await person('disable.agent.owner@example.org');
    const agent = await agentOf(owner, 'Disabled bot');
    await fakeSession(agent.id);
    await api('PATCH', `/users/${agent.id}`, { status: 'disabled' });
    expect(logouts).toEqual([{ sub: agent.id, sessionsAtSend: 1 }]);
    expect(await sessionCount(agent.id)).toBe(0);
  });

  it('deleting a person sends a logout for the person and for each agent before the rows go', async () => {
    const owner = await person('delete.person@example.org');
    const first = await agentOf(owner, 'First of two');
    const second = await agentOf(owner, 'Second of two');
    await fakeSession(owner.id);
    await fakeSession(first.id);

    const res = await api('DELETE', `/users/${owner.id}`);
    expect(res.status).toBe(204);
    expect(logouts.map((l) => l.sub).sort()).toEqual([owner.id, first.id].sort());
    expect(logouts.every((l) => l.sessionsAtSend === 1)).toBe(true);
    expect(await loadUser(t.pool, owner.id)).toBeUndefined();
    expect(await loadUser(t.pool, second.id)).toBeUndefined();
    expect(await sessionCount(owner.id)).toBe(0);
  });

  it('a refused deletion (last administrator) sends no logout and ends no session', async () => {
    const admin = await t.pool.query('SELECT id FROM users WHERE email = $1', [ADMIN_EMAIL]);
    await fakeSession(admin.rows[0].id);
    const res = await api('DELETE', `/users/${admin.rows[0].id}`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('last_admin');
    expect(logouts).toEqual([]);
    expect(await sessionCount(admin.rows[0].id)).toBe(1);
  });

  it('the inactivity cleanup sends the agents their logout when it deletes the owner', async () => {
    const owner = await person('inactive.owner@example.org');
    const agent = await agentOf(owner, 'Inactive owner bot');
    await fakeSession(agent.id);
    await t.pool.query(
      `UPDATE users SET status = 'disabled', created_at = now() - interval '900 days',
                        last_login_at = now() - interval '900 days' WHERE id = $1`,
      [owner.id],
    );
    const deleted = await deleteInactiveUsers({
      pool: t.pool,
      config: { ...t.config, retention: { ...t.config.retention, inactiveUserDeleteDays: 365 } },
      now: new Date(),
      getProvider: () => t.holder.current,
    });
    expect(deleted).toBe(1);
    expect(logouts).toEqual([{ sub: agent.id, sessionsAtSend: 1 }]);
    expect(await loadUser(t.pool, agent.id)).toBeUndefined();
  });
});

describe('metrics', () => {
  it('counts agents by state with one label, and people stay in tunnus_users', async () => {
    const owner = await person('metrics.owner@example.org');
    await agentOf(owner, 'Counted active');
    const paused = await agentOf(owner, 'Counted paused');
    await t.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [paused.id]);
    const locked = await agentOf(owner, 'Counted locked');
    await t.pool.query("UPDATE users SET status = 'disabled', admin_locked = true WHERE id = $1", [
      locked.id,
    ]);

    const res = await fetch(`${t.issuer}/metrics`, {
      headers: { authorization: 'Bearer agent-metrics-token' },
    });
    const text = await res.text();
    expect(text).toContain('# HELP tunnus_users People by status');
    const value = (/** @type {string} */ line) => {
      const m = new RegExp(`^${line.replace(/[{}"]/g, (c) => `\\${c}`)} (\\d+)$`, 'm').exec(text);
      return m ? Number(m[1]) : undefined;
    };
    expect(value('tunnus_agents{status="active"}')).toBeGreaterThanOrEqual(1);
    expect(value('tunnus_agents{status="disabled"}')).toBeGreaterThanOrEqual(1);
    expect(value('tunnus_agents{status="admin_disabled"}')).toBeGreaterThanOrEqual(1);
    const agentLines = text.split('\n').filter((l) => l.startsWith('tunnus_agents{'));
    expect(agentLines.every((l) => /^tunnus_agents\{status="[a-z_]+"\} /.test(l))).toBe(true);
    expect(text).not.toContain('agents.invalid');
  });
});

describe('owner implies agents in listing (account_type defaults in the handler)', () => {
  it('with owner and no account_type, lists that owner’s agents; the default stays person', async () => {
    const owner = await person('implied.owner@example.org');
    const other = await person('implied.other@example.org');
    const a = await agentOf(owner, 'Implied one');
    const b = await agentOf(owner, 'Implied two');
    await agentOf(other, 'Someone else');
    /** @param {string} query */
    const ids = async (query) =>
      (await api('GET', `/users?limit=200${query}`)).body.items.map((/** @type {any} */ u) => u.id);

    const implied = await ids(`&owner=${owner.id}`);
    expect(implied.sort()).toEqual([a.id, b.id].sort());
    // Explicit account_type wins: person with an owner matches no one.
    expect(await ids(`&owner=${owner.id}&account_type=person`)).toEqual([]);
    expect(await ids(`&owner=${owner.id}&account_type=all`)).toEqual(
      expect.arrayContaining([a.id, b.id]),
    );
    // Without owner, the default is still people only.
    const plain = await ids('');
    expect(plain).toContain(owner.id);
    expect(plain).not.toContain(a.id);
  });
});

describe('restricted MCP identity modes and agents', () => {
  /** The admin token this API call uses: its identity settings are the ones the router reads. */
  /** @param {string} mode */
  async function restrictTo(mode) {
    const { rows } = await t.pool.query(
      'SELECT id FROM admin_tokens WHERE user_id = $1 AND revoked_at IS NULL LIMIT 1',
      [t.adminId],
    );
    await t.pool.query(
      `INSERT INTO mcp_client_settings (owner_user_id, auth_kind, auth_client_key, identity_mode)
       VALUES ($1, 'admin_token', $2, $3)
       ON CONFLICT (owner_user_id, auth_kind, auth_client_key) DO UPDATE SET identity_mode = EXCLUDED.identity_mode`,
      [t.adminId, rows[0].id, mode],
    );
  }
  afterEach(async () => {
    await t.pool.query('DELETE FROM mcp_client_settings WHERE owner_user_id = $1', [t.adminId]);
  });

  /** Raw identifiers and direct fields of agents must not appear in any restricted response. */
  /** @param {any} body @param {{ id: string }} agent @param {string} ownerId @param {string} address */
  const leaksAgent = (body, agent, ownerId, address) => {
    const text = JSON.stringify(body);
    return [agent.id, ownerId, 'Restricted agent', address, '@agents.invalid'].some((s) =>
      text.includes(s),
    );
  };

  for (const mode of ['pseudo_ref', 'ref_only']) {
    describe(`in ${mode}`, () => {
      it('lists people only: a default list works and an agent or all or owner filter gets 400', async () => {
        // Unique per test: confirmed addresses are unique in the database.
        const address = `bot.${randomUUID()}@example.net`;
        const owner = await person(`${mode}.owner@example.org`);
        const agent = await agentOf(owner, 'Restricted agent');
        await t.pool.query('UPDATE users SET email = $2 WHERE id = $1', [agent.id, address]);
        await restrictTo(mode);

        const plain = await api('GET', '/users?limit=200');
        expect(plain.status).toBe(200);
        expect(leaksAgent(plain.body, agent, owner.id, address)).toBe(false);

        for (const query of ['account_type=agent', 'account_type=all', `owner=${owner.id}`]) {
          const res = await api('GET', `/users?${query}`);
          expect(res.status).toBe(400);
          expect(res.body.error.code).toBe('invalid_request');
          expect(leaksAgent(res.body, agent, owner.id, address)).toBe(false);
        }
      });

      it('getUser on an agent is refused with a 400 that names nothing of the agent', async () => {
        // Unique per test: confirmed addresses are unique in the database.
        const address = `bot.${randomUUID()}@example.net`;
        const owner = await person(`${mode}.get.owner@example.org`);
        const agent = await agentOf(owner, 'Restricted agent');
        await t.pool.query('UPDATE users SET email = $2 WHERE id = $1', [agent.id, address]);
        await restrictTo(mode);

        const res = await api('GET', `/users/${agent.id}`);
        expect(res.status).toBe(400);
        expect(leaksAgent(res.body, agent, owner.id, address)).toBe(false);
      });

      it('the audit listing never fails and never shows an agent, including after an agent sign-in', async () => {
        // Unique per test: confirmed addresses are unique in the database.
        const address = `bot.${randomUUID()}@example.net`;
        const tag = `test.${randomUUID().slice(0, 8)}`;
        const owner = await person(`${mode}.audit.owner@example.org`);
        const agent = await agentOf(owner, 'Restricted agent');
        await t.pool.query('UPDATE users SET email = $2 WHERE id = $1', [agent.id, address]);
        // What an agent sign-in and the owner's actions write: the agent as actor, as target, and
        // named in details by its id or confirmed address.
        await audit(t.pool, {
          actorUserId: agent.id,
          action: `${tag}.signin`,
          targetType: 'client',
          targetId: 'bc',
          ip: null,
          details: { sub: agent.id },
        });
        await audit(t.pool, {
          actorUserId: owner.id,
          action: `${tag}.target`,
          targetType: 'user',
          targetId: agent.id,
          ip: null,
          details: {},
        });
        await audit(t.pool, {
          actorUserId: owner.id,
          action: `${tag}.address`,
          targetType: 'client',
          targetId: 'bc',
          ip: null,
          details: { note: address },
        });
        // A person's own event: shown, with the person's id represented, not raw.
        await audit(t.pool, {
          actorUserId: owner.id,
          action: `${tag}.person`,
          targetType: 'user',
          targetId: owner.id,
          ip: null,
          details: {},
        });
        await restrictTo(mode);

        const res = await api('GET', `/audit-events?action=${tag}*&limit=50`);
        expect(res.status).toBe(200);
        expect(res.body.items.map((/** @type {any} */ e) => e.action)).toEqual([`${tag}.person`]);
        const text = JSON.stringify(res.body);
        expect(text).not.toContain(owner.id);
        expect(text).not.toContain(agent.id);
        expect(text).not.toContain(address);

        // The unrestricted listing is unchanged: the agent rows are there.
        await t.pool.query('DELETE FROM mcp_client_settings WHERE owner_user_id = $1', [t.adminId]);
        const open = await api('GET', `/audit-events?action=${tag}*&limit=50`);
        expect(open.body.items).toHaveLength(4);
        expect(open.body.items.map((/** @type {any} */ e) => e.actor_user_id)).toContain(agent.id);
      });
    });
  }
});
