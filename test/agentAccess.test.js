import { describe, expect, it } from 'vitest';
import { createFindAccount } from '../src/accounts.js';
import { clientAcceptsAgents, isHttpUrl, requestedResources } from '../src/oidc/agentAccess.js';
import {
  ALLOWED_METADATA_KEYS,
  OPERATOR_CLIENT_METADATA_PROPERTIES,
  validateMetadata,
  validateWithOidcProvider,
} from '../src/clients/validate.js';

const RESOURCE = 'https://mcp.example.org/mcp';
const ON = { enabled: true, resourceUrls: [RESOURCE] };
const CIMD_ID = 'https://app.example.org/client.json';

describe('clientAcceptsAgents', () => {
  it('refuses everything while the feature is off', () => {
    const client = { clientId: 'rp', allow_agents: true };
    expect(clientAcceptsAgents({ client, agents: { enabled: false, resourceUrls: [] } })).toBe(
      false,
    );
  });

  it('accepts a registered client only with allow_agents true, whatever the resources', () => {
    const agents = ON;
    expect(clientAcceptsAgents({ client: { clientId: 'rp' }, agents })).toBe(false);
    expect(clientAcceptsAgents({ client: { clientId: 'rp', allow_agents: false }, agents })).toBe(
      false,
    );
    expect(clientAcceptsAgents({ client: { clientId: 'rp', allow_agents: true }, agents })).toBe(
      true,
    );
    expect(
      clientAcceptsAgents({
        client: { client_id: 'rp', allow_agents: true },
        agents,
        resources: [],
      }),
    ).toBe(true);
  });

  it('refuses without a client', () => {
    expect(clientAcceptsAgents({ client: undefined, agents: ON })).toBe(false);
  });

  it('accepts a metadata-document client only for resources in AGENT_RESOURCE_URLS, all of them', () => {
    const client = { clientId: CIMD_ID, allow_agents: true };
    expect(clientAcceptsAgents({ client, agents: ON, resources: [RESOURCE] })).toBe(true);
    // A trailing slash on either side is the same resource.
    expect(clientAcceptsAgents({ client, agents: ON, resources: [`${RESOURCE}/`] })).toBe(true);
    expect(
      clientAcceptsAgents({
        client,
        agents: { enabled: true, resourceUrls: [`${RESOURCE}/`] },
        resources: [RESOURCE],
      }),
    ).toBe(true);
    // Not listed, or one of several not listed.
    expect(
      clientAcceptsAgents({ client, agents: ON, resources: ['https://other.example.org/mcp'] }),
    ).toBe(false);
    expect(
      clientAcceptsAgents({
        client,
        agents: ON,
        resources: [RESOURCE, 'https://other.example.org/mcp'],
      }),
    ).toBe(false);
    // No resource requested: nothing to match, so no.
    expect(clientAcceptsAgents({ client, agents: ON, resources: [] })).toBe(false);
  });

  it('ignores allow_agents on a metadata-document client: its own word does not count', () => {
    const client = { clientId: CIMD_ID, allow_agents: true };
    expect(
      clientAcceptsAgents({
        client,
        agents: { enabled: true, resourceUrls: [] },
        resources: [RESOURCE],
      }),
    ).toBe(false);
  });
});

describe('isHttpUrl and requestedResources', () => {
  it('tells a metadata-document id from a registered id', () => {
    expect(isHttpUrl(CIMD_ID)).toBe(true);
    expect(isHttpUrl('http://localhost:8080/client.json')).toBe(true);
    expect(isHttpUrl('rp')).toBe(false);
    expect(isHttpUrl(undefined)).toBe(false);
  });

  it('collects the request resource and the stored resource of the source, without duplicates', () => {
    expect(
      requestedResources({
        params: { resource: [RESOURCE, `${RESOURCE}/`] },
        sources: [{ resource: RESOURCE }, { aud: 'https://other.example.org/mcp' }, undefined],
      }),
    ).toEqual([RESOURCE, 'https://other.example.org/mcp']);
    expect(requestedResources({})).toEqual([]);
  });
});

describe('createFindAccount and the client', () => {
  /** @type {Record<string, any>} */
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
  const pool = /** @type {any} */ ({
    query: async (/** @type {string} */ sql) => ({
      rows: sql.includes('agent_groups ag') ? [] : [agentRow],
    }),
  });
  const find = createFindAccount(pool, '', { agentsEnabled: true, agentResourceUrls: [RESOURCE] });
  const ctxFor = (/** @type {any} */ client, params = {}) => ({ oidc: { client, params } });

  it('finds no agent when there is no client in the context', async () => {
    expect(await find({}, 'agent-1')).toBeUndefined();
  });

  it('refuses an agent at a registered client without allow_agents, and finds it with allow_agents', async () => {
    expect(await find(ctxFor({ clientId: 'rp' }), 'agent-1')).toBeUndefined();
    expect(await find(ctxFor({ clientId: 'rp', allow_agents: true }), 'agent-1')).toBeDefined();
  });

  it('uses the stored resource of a grant (the source), not only the request', async () => {
    const cimd = { clientId: CIMD_ID, allow_agents: true };
    // The request names nothing, the stored code names the listed resource: found.
    expect(await find(ctxFor(cimd), 'agent-1', { resource: RESOURCE })).toBeDefined();
    // The stored resource is not listed: refused, even if the request asks for a listed one.
    expect(
      await find(ctxFor(cimd, { resource: RESOURCE }), 'agent-1', {
        resource: 'https://other.example.org/mcp',
      }),
    ).toBeUndefined();
    // Nothing stored and nothing requested: refused.
    expect(await find(ctxFor(cimd), 'agent-1', undefined)).toBeUndefined();
  });

  it('keeps a person unaffected: no client needed', async () => {
    const personPool = /** @type {any} */ ({
      query: async () => ({ rows: [{ ...agentRow, account_type: 'person', owner_id: null }] }),
    });
    const findPerson = createFindAccount(personPool, '', { agentsEnabled: false });
    expect(await findPerson({}, 'agent-1')).toBeDefined();
  });
});

describe('allow_agents client metadata', () => {
  it('is an allowlisted, operator-only boolean key', () => {
    expect(ALLOWED_METADATA_KEYS.has('allow_agents')).toBe(true);
    expect(OPERATOR_CLIENT_METADATA_PROPERTIES).toContain('allow_agents');
    expect(
      validateMetadata({ redirect_uris: ['https://app.example.org/cb'], allow_agents: true })
        .allow_agents,
    ).toBe(true);
    expect(() =>
      validateMetadata({ redirect_uris: ['https://app.example.org/cb'], allow_agents: 'yes' }),
    ).toThrow(/must be a boolean/);
  });

  it('is refused on a service-only client, like allow_anonymous', async () => {
    await expect(
      validateWithOidcProvider({
        client_id: 'svc-agents',
        grant_types: ['client_credentials'],
        token_endpoint_auth_method: 'client_secret_basic',
        scope: 'print:submit',
        allowed_resources: [RESOURCE],
        allow_agents: true,
      }),
    ).rejects.toThrow(/allow_agents/);
  });
});

describe('AGENT_BLOCKED_RESOURCE_URLS', () => {
  const BLOCKED = 'https://secret.example.org/api';
  const agents = {
    enabled: true,
    resourceUrls: [RESOURCE, BLOCKED],
    blockedResourceUrls: [BLOCKED],
  };

  it('refuses an agent for a blocked resource, even for a registered client with allow_agents', () => {
    const client = { clientId: 'rp', allow_agents: true };
    expect(clientAcceptsAgents({ client, resources: [BLOCKED], agents })).toBe(false);
    expect(clientAcceptsAgents({ client, resources: [RESOURCE, `${BLOCKED}/`], agents })).toBe(
      false,
    );
  });

  it('wins over AGENT_RESOURCE_URLS for a metadata-document client', () => {
    expect(
      clientAcceptsAgents({ client: { client_id: CIMD_ID }, resources: [BLOCKED], agents }),
    ).toBe(false);
  });

  it('leaves other resources as they were', () => {
    const client = { clientId: 'rp', allow_agents: true };
    expect(clientAcceptsAgents({ client, resources: [RESOURCE], agents })).toBe(true);
  });
});
