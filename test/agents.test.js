import { describe, expect, it } from 'vitest';
import { createFindAccount, isAccountUsable } from '../src/accounts.js';
import { isGroupAllowedForAgents, isReservedAgentEmail } from '../src/agents.js';
import { loadAgentsConfig } from '../src/config.js';

describe('isGroupAllowedForAgents', () => {
  it('lets agents hold an ordinary group', () => {
    expect(isGroupAllowedForAgents('parish/staff', null)).toBe(true);
    expect(isGroupAllowedForAgents('administrators-of-nothing', null)).toBe(true);
  });

  it('refuses a group with a privileged name part, whatever the case', () => {
    for (const name of [
      'admin',
      'parish/admin',
      'Parish/Admins',
      'x.superuser',
      'owner',
      'a_owner_b',
      'a@admins',
      'a-admin-b',
    ]) {
      expect(isGroupAllowedForAgents(name, null), name).toBe(false);
    }
  });

  it('does not refuse a name part that only contains a privileged word', () => {
    expect(isGroupAllowedForAgents('parish/administration', null)).toBe(true);
  });

  it('lets an explicit column value decide, except for the group named exactly admin', () => {
    expect(isGroupAllowedForAgents('parish/admins', true)).toBe(true);
    expect(isGroupAllowedForAgents('parish/staff', false)).toBe(false);
    expect(isGroupAllowedForAgents('admin', true)).toBe(false);
  });
});

describe('isReservedAgentEmail', () => {
  it('matches the placeholder domain only', () => {
    expect(isReservedAgentEmail('agent-1@agents.invalid')).toBe(true);
    expect(isReservedAgentEmail(' Someone@AGENTS.invalid ')).toBe(true);
    expect(isReservedAgentEmail('someone@agents.invalid.example')).toBe(false);
    expect(isReservedAgentEmail('someone@example.org')).toBe(false);
    expect(isReservedAgentEmail(undefined)).toBe(false);
  });
});

describe('isAccountUsable', () => {
  const active = { status: 'active' };
  const agent = (/** @type {any} */ owner) => ({ ...active, account_type: 'agent', owner });

  it('keeps the person rule', () => {
    expect(isAccountUsable(active)).toBe(true);
    expect(isAccountUsable({ status: 'disabled' })).toBe(false);
  });

  it('needs the agent and its owner to be active', () => {
    expect(isAccountUsable(agent({ id: 'o', name: 'O', active: true }))).toBe(true);
    expect(isAccountUsable(agent({ id: 'o', name: 'O', active: false }))).toBe(false);
    expect(isAccountUsable(agent(null))).toBe(false);
    expect(
      isAccountUsable({ ...agent({ id: 'o', name: 'O', active: true }), status: 'disabled' }),
    ).toBe(false);
  });
});

describe('loadAgentsConfig', () => {
  it('is off by default with the documented defaults', () => {
    expect(loadAgentsConfig({})).toEqual({
      enabled: false,
      ownerGroups: [],
      maxPerOwner: 10,
      defaultDays: 90,
      resourceUrls: [],
      blockedResourceUrls: [],
      emailDomains: [],
    });
  });

  it('reads the settings', () => {
    const cfg = loadAgentsConfig({
      AGENTS_ENABLED: 'true',
      AGENT_OWNER_GROUPS: 'parish/staff, parish/volunteers',
      AGENT_MAX_PER_OWNER: '3',
      AGENT_DEFAULT_DAYS: '30',
      AGENT_RESOURCE_URLS: 'https://api.example.org/a/, https://api.example.org/b',
      AGENT_EMAIL_DOMAINS: ' Example.org, @mail.example.net ',
      AGENT_BLOCKED_RESOURCE_URLS: 'https://api.example.org/secret/',
    });
    expect(cfg).toEqual({
      enabled: true,
      ownerGroups: ['parish/staff', 'parish/volunteers'],
      maxPerOwner: 3,
      defaultDays: 30,
      resourceUrls: ['https://api.example.org/a', 'https://api.example.org/b'],
      blockedResourceUrls: ['https://api.example.org/secret'],
      emailDomains: ['example.org', 'mail.example.net'],
    });
  });

  it('rejects non-https resource URLs, a zero expiry and a negative limit', () => {
    expect(() =>
      loadAgentsConfig({ AGENT_BLOCKED_RESOURCE_URLS: 'http://api.example.org/a' }),
    ).toThrow('AGENT_BLOCKED_RESOURCE_URLS entries must be https URLs');
    expect(() => loadAgentsConfig({ AGENT_RESOURCE_URLS: 'http://api.example.org/a' })).toThrow(
      'AGENT_RESOURCE_URLS entries must be https URLs',
    );
    expect(() => loadAgentsConfig({ AGENT_RESOURCE_URLS: 'not a url' })).toThrow(
      'AGENT_RESOURCE_URLS entries must be https URLs',
    );
    expect(() => loadAgentsConfig({ AGENT_DEFAULT_DAYS: '0' })).toThrow(
      'AGENT_DEFAULT_DAYS must be at least 1',
    );
    expect(() => loadAgentsConfig({ AGENT_MAX_PER_OWNER: '-1' })).toThrow();
  });
});

describe('createFindAccount for agents', () => {
  /** A context whose client accepts agents (a registered client with allow_agents). */
  const acceptingAgents = { oidc: { client: { clientId: 'rp', allow_agents: true }, params: {} } };
  /** A loadUser row for an agent, with the owner's columns flat as the SQL returns them. */
  const agentRow = {
    id: 'agent-1',
    email: 'agent-agent-1@agents.invalid',
    display_name: 'Test agent',
    status: 'active',
    account_type: 'agent',
    owner_user_id: 'owner-1',
    owner_id: 'owner-1',
    owner_name: 'Owner One',
    owner_status: 'active',
    owner_activates_at: null,
    owner_disables_at: null,
    groups: [],
  };
  /**
   * A pool that answers the agent's group query with `groups` and the account query with `row`.
   * @param {Record<string, any>} row
   * @param {{ name: string, agents_allowed: boolean | null }[]} [groups]
   */
  const poolWith = (row, groups = [{ name: 'parish/staff', agents_allowed: null }]) =>
    /** @type {any} */ ({
      query: async (/** @type {string} */ sql) => ({
        rows: sql.includes('agent_groups ag') ? groups : [row],
      }),
    });

  it('returns agent claims without any address and with the owner', async () => {
    const findAccount = createFindAccount(poolWith(agentRow), 'https://auth.example.org', {
      agentsEnabled: true,
    });
    const account = await findAccount(acceptingAgents, 'agent-1');
    const claims = await account?.claims('id_token', 'openid');
    expect(claims).toEqual({
      sub: 'agent-1',
      account_type: 'agent',
      agent_owner: { sub: 'owner-1' },
      groups: ['parish/staff'],
    });
    expect(JSON.stringify(claims)).not.toContain('agents.invalid');
  });

  it('adds the name, with the suffix, and the owner name only with the profile scope', async () => {
    const findAccount = createFindAccount(poolWith(agentRow), '', { agentsEnabled: true });
    const claims = await (
      await findAccount(acceptingAgents, 'agent-1')
    )?.claims('userinfo', 'openid profile');
    expect(claims).toMatchObject({
      name: 'Test agent (agent)',
      agent_owner: { sub: 'owner-1', name: 'Owner One' },
    });
    expect(claims).not.toHaveProperty('email');
    expect(claims).not.toHaveProperty('picture');
    expect(claims).not.toHaveProperty('phone_number');
  });

  it('finds no agent while the feature is off, and none whose owner is inactive', async () => {
    const off = createFindAccount(poolWith(agentRow), '');
    expect(await off({}, 'agent-1')).toBeUndefined();
    const ownerOff = createFindAccount(poolWith({ ...agentRow, owner_status: 'disabled' }), '', {
      agentsEnabled: true,
    });
    expect(await ownerOff({}, 'agent-1')).toBeUndefined();
  });

  it('drops a picked group that agents may not hold, and never adds anything', async () => {
    const findAccount = createFindAccount(
      poolWith(agentRow, [
        { name: 'parish/staff', agents_allowed: null },
        { name: 'parish/admins', agents_allowed: null },
      ]),
      '',
      { agentsEnabled: true },
    );
    const claims = await (
      await findAccount(acceptingAgents, 'agent-1')
    )?.claims('id_token', 'openid');
    expect(claims?.groups).toEqual(['parish/staff']);
  });

  it('gives a person no agent claims', async () => {
    const person = { ...agentRow, account_type: 'person', owner_id: null };
    const findAccount = createFindAccount(poolWith(person), '', { agentsEnabled: true });
    const claims = await (
      await findAccount(acceptingAgents, 'agent-1')
    )?.claims('id_token', 'openid profile');
    expect(claims).not.toHaveProperty('account_type');
    expect(claims).not.toHaveProperty('agent_owner');
  });
});
