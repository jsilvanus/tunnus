import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as client from 'openid-client';
import { createUser, deleteUserAccount, findUserByEmail, loadUser } from '../src/accounts.js';
import {
  AgentError,
  createAgent,
  deleteAgent,
  listAgents,
  listAssignableGroups,
  pauseAgent,
  renameAgent,
  renewAgent,
  resumeAgent,
  setAgentGroups,
} from '../src/agents.js';
import {
  autoActivateScheduledUsers,
  autoDisableExpiredUsers,
  deleteInactiveUsers,
  warnInactiveUsers,
} from '../src/jobs/cleanup.js';
import { createSubscription } from '../src/subjects/events.js';
import { lookupSubjects } from '../src/subjects/lookup.js';
import { browser, POST_LOGOUT, REDIRECT, startTunnus } from './helpers/harness.js';
import { startAdmin } from './helpers/admin.js';

/** Resource the agent's access token is issued for (the client lists it in allowed_resources). */
const RESOURCE = 'https://api.example.org/resource';
const DAY = 86_400_000;

/**
 * The relying party. Refresh tokens need the refresh_token grant. A client with allowed_resources
 * would get the resource on every token, so the resource is allowed through ALLOWED_RESOURCE_ORIGINS
 * instead: a token is a JWT only when the request names it.
 */
const RP_CLIENT = {
  client_id: 'rp',
  client_secret: 'rp-secret',
  redirect_uris: [REDIRECT],
  post_logout_redirect_uris: [POST_LOGOUT],
  token_endpoint_auth_method: 'client_secret_post',
  grant_types: ['authorization_code', 'refresh_token'],
  first_party: true,
  always_include_groups: true,
  // Agents sign in to this relying party, so it accepts them (a client refuses agents by default).
  allow_agents: true,
};

/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let t;
/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let off;

beforeAll(async () => {
  t = await startTunnus({
    schema: 'tunnus_agents_test',
    env: {
      AGENTS_ENABLED: 'true',
      AGENT_DEFAULT_DAYS: '90',
      ALLOWED_RESOURCE_ORIGINS: 'https://api.example.org',
    },
    clients: [RP_CLIENT],
  });
  off = await startTunnus({ schema: 'tunnus_agents_off_test', clients: [RP_CLIENT] });
});
afterAll(async () => {
  await t?.close();
  await off?.close();
});

/** The config the agent functions read, with some settings replaced. */
const cfg = (/** @type {Record<string, unknown>} */ agents = {}) => ({
  ...t.config,
  agents: { ...t.config.agents, ...agents },
});

/**
 * A person with the given groups. Groups are created when missing.
 * @param {string} email
 * @param {string[]} [groups]
 */
async function person(email, groups = []) {
  const id = await createUser(t.pool, email, [], email.split('@')[0]);
  for (const name of groups) await addGroup(id, name);
  return { id, email };
}

/** @param {string} userId @param {string} name */
async function addGroup(userId, name) {
  await t.pool.query('INSERT INTO groups (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name]);
  await t.pool.query(
    `INSERT INTO user_groups (user_id, group_id) SELECT $1, id FROM groups WHERE name = $2
     ON CONFLICT DO NOTHING`,
    [userId, name],
  );
}

/** @param {string} userId @param {string} name */
async function removeGroup(userId, name) {
  await t.pool.query(
    'DELETE FROM user_groups WHERE user_id = $1 AND group_id = (SELECT id FROM groups WHERE name = $2)',
    [userId, name],
  );
}

/**
 * Tokens for an agent. Browser sign-in for agents comes in phase 4, so the owner signs in through the
 * normal flow and the rows of that sign-in (code, grant, refresh token) are then reassigned to the
 * agent. The code exchange and everything after it are the same as for an agent that signed in itself.
 * @param {Awaited<ReturnType<typeof startTunnus>>} h
 * @param {{ id: string, email: string }} owner
 * @param {string} agentId
 */
async function agentTokens(h, owner, agentId, { resource = true } = {}) {
  const b = browser();
  const { page, verifier, state } = await h.startAuth(b, {
    scope: 'openid email profile offline_access groups',
    prompt: 'consent',
    // With a resource the access token is a JWT; userinfo accepts only tokens without one.
    ...(resource ? { resource: RESOURCE } : {}),
  });
  const done = await signInExisting(
    h,
    b,
    /** @type {string} */ (h.interactionPath(page.body)),
    owner.email,
  );
  await h.pool.query(
    `UPDATE oidc_payloads SET payload = jsonb_set(payload, '{accountId}', to_jsonb($2::text))
      WHERE payload->>'accountId' = $1`,
    [owner.id, agentId],
  );
  return h.exchange(done.finalUrl, verifier, state);
}

/**
 * Sign an existing person in through the code and the consent page. The shared harness helper
 * assumes a new address (it posts the name step), so it does not fit an owner who asks for consent.
 * @param {Awaited<ReturnType<typeof startTunnus>>} h
 * @param {ReturnType<typeof browser>} b
 * @param {string} path
 * @param {string} email
 */
async function signInExisting(h, b, path, email) {
  const before = h.mails.length;
  await b.post(`${h.origin}${path}/email`, { email });
  await vi.waitFor(() => expect(h.mails.length).toBeGreaterThan(before));
  let done = await b.post(`${h.origin}${path}/code`, {
    code: /** @type {any} */ (h.mails.at(-1)).code,
  });
  // The identity step (an owner with an agent) comes before the consent step.
  if (!done.finalUrl.startsWith(REDIRECT) && done.body.includes('/self"')) {
    const selfPath = /** @type {string} */ (h.interactionPath(done.body));
    done = await b.post(`${h.origin}${selfPath}/self`, {});
  }
  if (!done.finalUrl.startsWith(REDIRECT) && done.body.includes('/confirm"')) {
    const next = /** @type {string} */ (h.interactionPath(done.body));
    done = await b.post(`${h.origin}${next}/confirm`, {});
  }
  return done;
}

/** @param {string} jwt */
const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

/**
 * An agent for the owner, with the default config (limit 10, feature on).
 * @param {{ id: string }} owner
 * @param {string} [label]
 */
async function agentOf(owner, label = 'Test agent') {
  const made = await createAgent({ pool: t.pool, config: cfg() }, owner.id, label);
  return made;
}

/** @param {string} id */
const status = async (id) =>
  (await t.pool.query('SELECT status FROM users WHERE id = $1', [id])).rows[0]?.status;

describe('agent accounts: ownership, limits and feature flag', () => {
  it('creates an agent with its own id, a placeholder address, no admin rights and an expiry', async () => {
    const owner = await person('own.basic@example.org');
    const made = await agentOf(owner);
    const { rows } = await t.pool.query(
      'SELECT account_type, owner_user_id, email, is_admin, status, disables_at FROM users WHERE id = $1',
      [made.id],
    );
    expect(rows[0]).toMatchObject({
      account_type: 'agent',
      owner_user_id: owner.id,
      email: `agent-${made.id}@agents.invalid`,
      is_admin: false,
      status: 'active',
    });
    const days = (new Date(rows[0].disables_at).getTime() - Date.now()) / DAY;
    expect(days).toBeGreaterThan(89);
    expect(days).toBeLessThanOrEqual(90);
  });

  it('refuses an agent as owner, and an owner whose account is not active', async () => {
    const owner = await person('own.refused@example.org');
    const made = await agentOf(owner);
    await expect(agentOf({ id: made.id })).rejects.toMatchObject({ code: 'forbidden' });
    await t.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [owner.id]);
    await expect(agentOf(owner)).rejects.toMatchObject({ code: 'owner_inactive' });
    await t.pool.query("UPDATE users SET status = 'active' WHERE id = $1", [owner.id]);
  });

  it('enforces the per-owner limit under the owner row lock', async () => {
    const owner = await person('own.limit@example.org');
    const limited = cfg({ maxPerOwner: 2 });
    await createAgent({ pool: t.pool, config: limited }, owner.id, 'One');
    await createAgent({ pool: t.pool, config: limited }, owner.id, 'Two');
    await expect(
      createAgent({ pool: t.pool, config: limited }, owner.id, 'Three'),
    ).rejects.toMatchObject({
      status: 409,
      code: 'limit_reached',
    });
    expect((await listAgents(t.pool, owner.id)).length).toBe(2);
  });

  it("another person's agent is untouchable: every change gives not found", async () => {
    const owner = await person('own.victim@example.org');
    const intruder = await person('own.intruder@example.org');
    const made = await agentOf(owner, 'Mine');
    const deps = { pool: t.pool, config: cfg() };
    const attempts = [
      () => renameAgent(deps, intruder.id, made.id, 'Stolen'),
      () => setAgentGroups(deps, intruder.id, made.id, []),
      () => pauseAgent(deps, intruder.id, made.id),
      () => resumeAgent(deps, intruder.id, made.id),
      () => renewAgent(deps, intruder.id, made.id),
      () => deleteAgent(deps, intruder.id, made.id),
    ];
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toMatchObject({ status: 404, code: 'not_found' });
    }
    expect(await renameAgent(deps, owner.id, made.id, 'Still mine')).toEqual({
      id: made.id,
      name: 'Still mine',
    });
    await expect(
      renameAgent(deps, owner.id, '00000000-0000-4000-8000-000000000000', 'x'),
    ).rejects.toMatchObject({
      status: 404,
    });
    await expect(renameAgent(deps, owner.id, 'not-a-uuid', 'x')).rejects.toBeInstanceOf(AgentError);
  });

  it('refuses to create agents while the feature is off', async () => {
    const owner = await person('own.off@example.org');
    await expect(
      createAgent(
        {
          pool: off.pool,
          config: { ...off.config, agents: { ...off.config.agents, enabled: false } },
        },
        owner.id,
        'Nope',
      ),
    ).rejects.toMatchObject({ code: 'feature_disabled' });
  });

  it('keeps the placeholder domain out of sign-up, user creation and email lookup', async () => {
    const owner = await person('own.reserved@example.org');
    const made = await agentOf(owner);
    const address = `agent-${made.id}@agents.invalid`;
    await expect(createUser(t.pool, 'someone@agents.invalid', [])).rejects.toMatchObject({
      code: 'reserved_email',
    });
    expect(await findUserByEmail(t.pool, address)).toBeUndefined();

    const before = t.mails.length;
    const b = browser();
    const { page } = await t.startAuth(b);
    await b.post(`${t.origin}${t.interactionPath(page.body)}/email`, {
      email: 'new@agents.invalid',
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(t.mails.length).toBe(before);
  });
});

describe('groups an agent may hold', () => {
  it('a picked group disappears when the owner loses it', async () => {
    const owner = await person('grp.lose@example.org', ['g1/staff']);
    const made = await agentOf(owner);
    const deps = { pool: t.pool, config: cfg() };
    await setAgentGroups(deps, owner.id, made.id, ['g1/staff']);
    expect((await loadUser(t.pool, made.id))?.groups).toEqual(['g1/staff']);

    await removeGroup(owner.id, 'g1/staff');
    expect((await loadUser(t.pool, made.id))?.groups).toEqual([]);
  });

  it('a group the owner only has through an implication can be picked, and brings nothing else', async () => {
    const owner = await person('grp.implied@example.org', ['g2/staff']);
    await t.pool.query("INSERT INTO groups (name) VALUES ('g2/members') ON CONFLICT DO NOTHING");
    await t.pool.query(
      `INSERT INTO group_implications (source_group_id, implied_group_id)
       SELECT s.id, m.id FROM groups s, groups m WHERE s.name = 'g2/staff' AND m.name = 'g2/members'`,
    );
    const made = await agentOf(owner);
    const deps = { pool: t.pool, config: cfg() };
    const result = await setAgentGroups(deps, owner.id, made.id, ['g2/members']);
    expect(result.groups).toEqual(['g2/members']);
    expect((await loadUser(t.pool, made.id))?.groups).toEqual(['g2/members']);
    expect(await listAssignableGroups(t.pool, owner.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'g2/members' }),
        expect.objectContaining({ name: 'g2/staff' }),
      ]),
    );
  });

  it('an implied admin group never appears, and cannot be picked', async () => {
    const owner = await person('grp.admin@example.org', ['g3/staff']);
    await t.pool.query(
      "INSERT INTO groups (name) VALUES ('g3/admins'), ('g3/staff-helpers') ON CONFLICT DO NOTHING",
    );
    await t.pool.query(
      `INSERT INTO group_implications (source_group_id, implied_group_id)
       SELECT s.id, a.id FROM groups s, groups a WHERE s.name = 'g3/staff' AND a.name = 'g3/admins'`,
    );
    const made = await agentOf(owner);
    const deps = { pool: t.pool, config: cfg() };
    await expect(setAgentGroups(deps, owner.id, made.id, ['g3/admins'])).rejects.toMatchObject({
      status: 400,
      code: 'group_not_allowed',
    });
    await setAgentGroups(deps, owner.id, made.id, []);
    expect((await loadUser(t.pool, made.id))?.groups).toEqual([]);
    expect(await listAssignableGroups(t.pool, owner.id)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'g3/admins' })]),
    );

    await t.pool.query(
      `INSERT INTO group_implications (source_group_id, implied_group_id)
       SELECT s.id, a.id FROM groups s, groups a WHERE s.name = 'g3/staff' AND a.name = 'g3/staff-helpers'`,
    );
    await setAgentGroups(deps, owner.id, made.id, ['g3/staff-helpers']);
    expect((await loadUser(t.pool, made.id))?.groups).toEqual(['g3/staff-helpers']);
  });

  it('refuses a group the owner does not hold', async () => {
    const owner = await person('grp.notheld@example.org');
    await t.pool.query("INSERT INTO groups (name) VALUES ('g4/other') ON CONFLICT DO NOTHING");
    const made = await agentOf(owner);
    await expect(
      setAgentGroups({ pool: t.pool, config: cfg() }, owner.id, made.id, ['g4/other']),
    ).rejects.toMatchObject({ status: 400, code: 'group_not_held' });
  });
});

describe('tokens of an agent', () => {
  it('a disabled owner stops a refresh token grant, through the admin API', async () => {
    const h = await startAdmin({
      schema: 'tunnus_agents_admin_test',
      env: { AGENTS_ENABLED: 'true', ALLOWED_RESOURCE_ORIGINS: 'https://api.example.org' },
      clients: [RP_CLIENT],
    });
    try {
      const owner = await createUser(h.pool, 'refresh.owner@example.org', [], 'Owner');
      const made = await createAgent({ pool: h.pool, config: h.config }, owner, 'Refresher');
      const tokens = await agentTokens(
        h,
        { id: owner, email: 'refresh.owner@example.org' },
        made.id,
      );
      expect(tokens.refresh_token).toBeTruthy();
      const again = await client.refreshTokenGrant(
        h.rp,
        /** @type {string} */ (tokens.refresh_token),
      );
      expect(claimsOf(/** @type {string} */ (again.id_token))).toMatchObject({ sub: made.id });

      const res = await h.api('PATCH', `/users/${owner}`, { body: { status: 'disabled' } });
      expect(res.status).toBe(200);
      await expect(
        client.refreshTokenGrant(h.rp, /** @type {string} */ (again.refresh_token)),
      ).rejects.toThrow();
    } finally {
      await h.close();
    }
  });

  it('a refresh works out the groups again', async () => {
    const owner = await person('refresh.groups@example.org', ['g5/staff']);
    const made = await agentOf(owner);
    await setAgentGroups({ pool: t.pool, config: cfg() }, owner.id, made.id, ['g5/staff']);
    const tokens = await agentTokens(t, owner, made.id);
    expect(claimsOf(/** @type {string} */ (tokens.id_token)).groups).toEqual(['g5/staff']);

    await removeGroup(owner.id, 'g5/staff');
    const refreshed = await client.refreshTokenGrant(
      t.rp,
      /** @type {string} */ (tokens.refresh_token),
    );
    expect(claimsOf(/** @type {string} */ (refreshed.id_token)).groups).toEqual([]);
  });

  it('ID token, access token and userinfo carry the agent claims and never the placeholder address', async () => {
    const owner = await person('claims.owner@example.org', ['g6/staff']);
    const made = await agentOf(owner, 'Claims agent');
    await setAgentGroups({ pool: t.pool, config: cfg() }, owner.id, made.id, ['g6/staff']);
    const tokens = await agentTokens(t, owner, made.id);

    const idToken = claimsOf(/** @type {string} */ (tokens.id_token));
    const accessToken = claimsOf(tokens.access_token);
    const plain = await agentTokens(t, owner, made.id, { resource: false });
    const userinfo = await client.fetchUserInfo(t.rp, plain.access_token, made.id);

    for (const payload of [idToken, accessToken, userinfo]) {
      expect(payload).toMatchObject({
        sub: made.id,
        account_type: 'agent',
        agent_owner: { sub: owner.id, name: 'claims.owner' },
        name: 'Claims agent (agent)',
        groups: ['g6/staff'],
      });
      expect(payload).not.toHaveProperty('email');
      expect(payload).not.toHaveProperty('phone_number');
      expect(JSON.stringify(payload)).not.toContain('agents.invalid');
      expect(JSON.stringify(payload)).not.toContain(owner.email);
    }
  });

  it('removing a group ends the refresh tokens of the agent', async () => {
    const owner = await person('grp.revoke@example.org', ['g7/staff']);
    const made = await agentOf(owner);
    const deps = { pool: t.pool, config: cfg() };
    await setAgentGroups(deps, owner.id, made.id, ['g7/staff']);
    const tokens = await agentTokens(t, owner, made.id);

    await setAgentGroups(deps, owner.id, made.id, []);
    const left = await t.pool.query(
      "SELECT count(*)::int AS n FROM oidc_payloads WHERE payload->>'accountId' = $1",
      [made.id],
    );
    expect(left.rows[0].n).toBe(0);
    await expect(
      client.refreshTokenGrant(t.rp, /** @type {string} */ (tokens.refresh_token)),
    ).rejects.toThrow();
  });

  it("a person's tokens carry no agent claims", async () => {
    const owner = await person('claims.person@example.org');
    const tokens = await agentTokens(t, owner, owner.id);
    const idToken = claimsOf(/** @type {string} */ (tokens.id_token));
    const accessToken = claimsOf(tokens.access_token);
    for (const payload of [idToken, accessToken]) {
      expect(payload).not.toHaveProperty('account_type');
      expect(payload).not.toHaveProperty('agent_owner');
    }
  });
});

describe('lifecycle: pause, resume, renew, delete', () => {
  it('pausing ends the agent sessions, resuming does not bring them back', async () => {
    const owner = await person('life.pause@example.org');
    const made = await agentOf(owner);
    const tokens = await agentTokens(t, owner, made.id);
    const deps = { pool: t.pool, config: cfg() };

    await pauseAgent(deps, owner.id, made.id);
    expect(await status(made.id)).toBe('disabled');
    const left = await t.pool.query(
      "SELECT count(*)::int AS n FROM oidc_payloads WHERE payload->>'accountId' = $1",
      [made.id],
    );
    expect(left.rows[0].n).toBe(0);
    await expect(
      client.refreshTokenGrant(t.rp, /** @type {string} */ (tokens.refresh_token)),
    ).rejects.toThrow();

    await resumeAgent(deps, owner.id, made.id);
    expect(await status(made.id)).toBe('active');
  });

  it('an agent past its expiry cannot be resumed until it is renewed', async () => {
    const owner = await person('life.expiry@example.org');
    const made = await agentOf(owner);
    const deps = { pool: t.pool, config: cfg() };
    await t.pool.query(
      "UPDATE users SET status = 'disabled', disables_at = now() - interval '1 day' WHERE id = $1",
      [made.id],
    );
    await expect(resumeAgent(deps, owner.id, made.id)).rejects.toMatchObject({
      status: 409,
      code: 'expired',
    });

    const renewed = await renewAgent(deps, owner.id, made.id);
    expect(renewed.status).toBe('active');
    expect(new Date(renewed.disables_at).getTime()).toBeGreaterThan(Date.now());
    expect(await status(made.id)).toBe('active');
  });

  it('deleting an agent removes it', async () => {
    const owner = await person('life.delete@example.org');
    const made = await agentOf(owner);
    await deleteAgent({ pool: t.pool, config: cfg() }, owner.id, made.id);
    expect(await loadUser(t.pool, made.id)).toBeUndefined();
  });

  it('a renamed agent keeps its groups and its name shows in the list', async () => {
    const owner = await person('life.rename@example.org');
    const made = await agentOf(owner, 'Old');
    await renameAgent({ pool: t.pool, config: cfg() }, owner.id, made.id, 'New');
    const [item] = await listAgents(t.pool, owner.id);
    expect(item).toMatchObject({ id: made.id, name: 'New', active: true, groups: [] });
  });
});

describe('owners and their agents', () => {
  it('deleting an owner queues one user.deleted event per account', async () => {
    const owner = await person('del.owner@example.org');
    const first = await agentOf(owner, 'First');
    const second = await agentOf(owner, 'Second');
    await createSubscription(t.pool, t.config.keyEncryptionSecret, {
      clientId: 'rp',
      url: 'https://subscriber.example.org/hook',
      events: ['user.deleted'],
    });
    await deleteUserAccount(t.pool, owner.id, { reason: 'admin' });

    const { rows } = await t.pool.query(
      `SELECT payload->>'sub' AS sub, payload->>'reason' AS reason FROM subject_event_outbox
        WHERE event = 'user.deleted' AND payload->>'sub' = ANY($1) ORDER BY payload->>'sub'`,
      [[owner.id, first.id, second.id]],
    );
    expect(rows.map((r) => r.sub).sort()).toEqual([owner.id, first.id, second.id].sort());
    expect(rows.every((r) => r.reason === 'admin')).toBe(true);
    expect(await loadUser(t.pool, first.id)).toBeUndefined();
  });

  it('an active agent of a disabled owner is reported as disabled', async () => {
    const owner = await person('lookup.owner@example.org');
    const made = await agentOf(owner);
    expect(await lookupSubjects(t.pool, [made.id])).toEqual([{ sub: made.id, status: 'active' }]);
    await t.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [owner.id]);
    expect(await lookupSubjects(t.pool, [made.id])).toEqual([{ sub: made.id, status: 'disabled' }]);
    await t.pool.query("UPDATE users SET status = 'active' WHERE id = $1", [owner.id]);
  });

  it('agents are never warned or deleted for inactivity, and the owner auto-disable leaves them alone', async () => {
    const owner = await person('cleanup.owner@example.org');
    const made = await agentOf(owner);
    const now = new Date();
    await t.pool.query('UPDATE users SET created_at = $2, last_login_at = NULL WHERE id = $1', [
      made.id,
      new Date(now.getTime() - 800 * DAY),
    ]);
    /** @type {string[]} */
    const sent = [];
    const mailer = {
      async sendInactiveWarning(/** @type {string} */ to) {
        sent.push(to);
      },
    };
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    await warnInactiveUsers({
      pool: t.pool,
      config: t.config,
      mailer: /** @type {any} */ (mailer),
      logger,
      now,
      cap: 100,
    });
    expect(sent).not.toContain(`agent-${made.id}@agents.invalid`);
    await deleteInactiveUsers({ pool: t.pool, config: t.config, now });
    expect(await loadUser(t.pool, made.id)).toBeDefined();

    const other = await agentOf(owner, 'Second');
    await t.pool.query('UPDATE users SET disables_at = $2 WHERE id = $1', [
      other.id,
      new Date(now.getTime() - DAY),
    ]);
    await autoDisableExpiredUsers({ pool: t.pool, config: t.config, logger, now });
    expect(await status(other.id)).toBe('disabled');

    await t.pool.query('UPDATE users SET disables_at = $2 WHERE id = $1', [
      owner.id,
      new Date(now.getTime() - DAY),
    ]);
    await autoDisableExpiredUsers({ pool: t.pool, config: t.config, logger, now });
    expect(await status(owner.id)).toBe('disabled');
    expect(await status(made.id)).toBe('active');
  });
});

describe('admin lock: an administrator disables an agent', () => {
  /** @type {Awaited<ReturnType<typeof startAdmin>>} */
  let h;
  beforeAll(async () => {
    h = await startAdmin({
      schema: 'tunnus_agents_lock_test',
      env: { AGENTS_ENABLED: 'true', AGENT_DEFAULT_DAYS: '90' },
      clients: [RP_CLIENT],
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  /** @param {string} id */
  const locked = async (id) =>
    (await h.pool.query('SELECT admin_locked FROM users WHERE id = $1', [id])).rows[0]
      ?.admin_locked;

  /** @param {string} id @param {'disabled' | 'active'} value */
  const setStatus = async (id, value) => {
    const res = await h.api('PATCH', `/users/${id}`, { body: { status: value } });
    expect(res.status).toBe(200);
  };

  const ownerDeps = () => ({ pool: h.pool, config: h.config });

  /** @param {string} id */
  const adminStatus = async (id) =>
    (await h.pool.query('SELECT status FROM users WHERE id = $1', [id])).rows[0]?.status;

  it('locks the agent; the owner cannot resume or renew it until an administrator enables it', async () => {
    const owner = await createUser(h.pool, 'lock.active@example.org', [], 'Owner');
    const made = await createAgent({ pool: h.pool, config: h.config }, owner, 'Locked');
    const deps = ownerDeps();

    await setStatus(made.id, 'disabled');
    expect(await locked(made.id)).toBe(true);
    expect(await adminStatus(made.id)).toBe('disabled');

    await expect(resumeAgent(deps, owner, made.id)).rejects.toMatchObject({
      status: 403,
      code: 'admin_locked',
    });
    await expect(renewAgent(deps, owner, made.id)).rejects.toMatchObject({
      status: 403,
      code: 'admin_locked',
    });
    const [item] = (await listAgents(h.pool, owner)).filter((a) => a.id === made.id);
    expect(item).toMatchObject({ admin_locked: true, status: 'disabled', active: false });

    // The owner keeps rename and groups on a locked agent.
    expect(await renameAgent(deps, owner, made.id, 'Still locked')).toEqual({
      id: made.id,
      name: 'Still locked',
    });
    await setAgentGroups(deps, owner, made.id, []);
    expect(await adminStatus(made.id)).toBe('disabled');

    await setStatus(made.id, 'active');
    expect(await locked(made.id)).toBe(false);
    expect(await adminStatus(made.id)).toBe('active');
    const [after] = (await listAgents(h.pool, owner)).filter((a) => a.id === made.id);
    expect(after).toMatchObject({ admin_locked: false, active: true });
  });

  it('locks an agent the owner had already paused, and the owner resumes it after the admin enables it', async () => {
    const owner = await createUser(h.pool, 'lock.paused@example.org', [], 'Owner');
    const made = await createAgent({ pool: h.pool, config: h.config }, owner, 'Paused first');
    const deps = ownerDeps();

    await pauseAgent(deps, owner, made.id);
    expect(await locked(made.id)).toBe(false);
    await setStatus(made.id, 'disabled');
    expect(await locked(made.id)).toBe(true);
    await expect(resumeAgent(deps, owner, made.id)).rejects.toMatchObject({
      code: 'admin_locked',
    });

    await setStatus(made.id, 'active');
    expect(await locked(made.id)).toBe(false);
    await pauseAgent(deps, owner, made.id);
    await resumeAgent(deps, owner, made.id);
    expect(await adminStatus(made.id)).toBe('active');
  });

  it('the owner can resume again after a normal pause, because no lock was set', async () => {
    const owner = await createUser(h.pool, 'lock.normal@example.org', [], 'Owner');
    const made = await createAgent({ pool: h.pool, config: h.config }, owner, 'Normal');
    const deps = ownerDeps();

    await pauseAgent(deps, owner, made.id);
    expect(await locked(made.id)).toBe(false);
    await resumeAgent(deps, owner, made.id);
    expect(await adminStatus(made.id)).toBe('active');
  });

  it('the scheduled reactivation does not reactivate a locked agent', async () => {
    const owner = await createUser(h.pool, 'lock.scheduled@example.org', [], 'Owner');
    const made = await createAgent({ pool: h.pool, config: h.config }, owner, 'Scheduled');
    await setStatus(made.id, 'disabled');
    await h.pool.query("UPDATE users SET activates_at = now() - interval '1 day' WHERE id = $1", [
      made.id,
    ]);
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    await autoActivateScheduledUsers({ pool: h.pool, logger, now: new Date() });
    expect(await adminStatus(made.id)).toBe('disabled');
    expect(await locked(made.id)).toBe(true);
  });

  it('a person is never locked', async () => {
    const person = await createUser(h.pool, 'lock.person@example.org', [], 'Person');
    await setStatus(person, 'disabled');
    expect(await locked(person)).toBe(false);
    await setStatus(person, 'active');
  });
});
