import { describe, expect, it } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { loadSpec } from '../src/admin/spec.js';
import { ApiError } from '../src/client/http.js';
import { createMcpServer, mcpTools } from '../src/mcp/server.js';

const spec = loadSpec();
const USER_ID = '6f1b1d0e-3c1e-4c7a-9a52-2f0f5a3c9b11';
const USER = {
  id: USER_ID,
  email: 'person@example.org',
  display_name: 'Private Person',
  title: 'Private title',
  phone_number: '+358000000',
  status: 'active',
  is_admin: false,
  created_at: '2026-01-01T00:00:00.000Z',
  last_login_at: null,
  last_email_verified_at: null,
  activates_at: null,
  disables_at: null,
  disabled_at: null,
  totp_enabled: false,
  groups: [],
};

/** The subject id behind the test person's label. */
const SUBJECT = 'b1c2d3e4-0000-4000-8000-000000000001';

/**
 * The identity object the hosted endpoint gives the server (src/mcp/http.js, src/mcp/identity.js):
 * `begin()` gives one object per tool call, with the forms of that call only.
 * @param {string} mode
 */
function identityFor(mode) {
  /** @type {any[]} */
  const recorded = [];
  const identity = {
    mode,
    sessionHash: 'session-a',
    begin: () => {
      /** @type {Map<string, string>} */
      const labels = new Map();
      /** @type {{ userId: string, pseudonymId: string }[]} */
      const lookups = [];
      /** @type {Map<string, string>} */
      const forms = new Map();
      return {
        mode,
        sessionHash: 'session-a',
        labels,
        lookups,
        /** @param {string} value @param {{ allowUnlinked?: boolean }} [options] */
        resolveUser: async (value, options) => {
          if (options?.allowUnlinked) {
            if (value === 'pseudo:Unlinked Person' || value === 'ref:' + 'B'.repeat(43)) {
              return 'subject:' + SUBJECT.replace('0001', '0002');
            }
            if (value === 'pseudo:Linked Person') {
              const err = new Error('This identity is already linked to a Tunnus account');
              /** @type {any} */ (err).code = 'target_already_linked';
              throw err;
            }
          }
          if (mode === 'ref_only' && value.startsWith('pseudo:'))
            throw new Error('invalid reference');
          if (value === 'pseudo:Person B') {
            labels.set(value, SUBJECT);
            lookups.push({ userId: USER_ID, pseudonymId: 'p-1' });
            forms.set(USER_ID, value);
            return USER_ID;
          }
          if (value === 'ref:' + 'A'.repeat(43)) {
            forms.set(USER_ID, value);
            return USER_ID;
          }
          throw new Error('invalid reference');
        },
        /** @param {string} userId @param {{ listing?: boolean }} [options] */
        representUser: async (userId, options = {}) => {
          expect(userId).toBe(USER_ID);
          if (!options.listing && forms.has(userId))
            return /** @type {string} */ (forms.get(userId));
          return 'ref:' + 'A'.repeat(43);
        },
      };
    },
    currentLabels: async () => new Map([['pseudo:Person B', SUBJECT]]),
    /** @param {any} lookup */
    recordLookup: async (lookup) => {
      recorded.push(lookup);
    },
  };
  return { identity, recorded };
}

/**
 * @param {{ mode?: string, callApi?: (op: any, args: any) => Promise<any>, state?: any }} [opts]
 * @returns {Promise<{ client: any, server: any, recorded: any[] }>}
 */
async function connect({ mode, callApi, state } = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const { identity, recorded } = identityFor(/** @type {any} */ (mode));
  const server = createMcpServer({
    spec,
    callApi: /** @type {any} */ (callApi),
    identity: mode === undefined || mode === 'open' ? null : /** @type {any} */ (identity),
    state: state ?? {
      mode: 'commit-list',
      fixedTimeUntil: null,
      listLocked: false,
      commitList: [],
    },
  });
  await server.connect(serverTransport);
  const client = new Client({ name: 'identity-test', version: '1.0.0' });
  await client.connect(clientTransport);
  return { client, server, recorded };
}

describe('MCP restricted identity modes', () => {
  it('projects user records to a reference of the session, never to a pseudonym', async () => {
    const { client } = await connect({
      mode: 'pseudo_ref',
      callApi: async () => ({ status: 200, body: { items: [USER], next_cursor: null } }),
    });
    const result = await client.callTool({ name: 'listUsers', arguments: {} });
    expect(result.structuredContent.items[0]).toMatchObject({
      id: 'ref:' + 'A'.repeat(43),
      status: 'active',
      is_admin: false,
    });
    for (const key of ['email', 'display_name', 'title', 'phone_number']) {
      expect(result.structuredContent.items[0]).not.toHaveProperty(key);
    }
    expect(JSON.stringify(result)).not.toContain(USER_ID);
    expect(JSON.stringify(result)).not.toContain('person@example.org');
  });

  it('restricted modes drop an agent owner, with the owner id and name', async () => {
    const OWNER_ID = 'a0000000-0000-4000-8000-000000000001';
    const agent = {
      ...USER,
      account_type: 'agent',
      owner: { id: OWNER_ID, name: 'Owner Name' },
      email: null,
    };
    const { client } = await connect({
      mode: 'pseudo_ref',
      callApi: async () => ({ status: 200, body: { items: [agent], next_cursor: null } }),
    });
    const result = await client.callTool({ name: 'listUsers', arguments: {} });
    expect(result.structuredContent.items[0]).toMatchObject({ account_type: 'agent' });
    expect(result.structuredContent.items[0]).not.toHaveProperty('owner');
    expect(JSON.stringify(result)).not.toContain('Owner Name');
    expect(JSON.stringify(result)).not.toContain(OWNER_ID);
  });

  it('does not expose direct-identity search filters in restricted mode', () => {
    const tools = mcpTools(spec, 'pseudo_ref');
    const listUsers = /** @type {any} */ (tools.find((tool) => tool.name === 'listUsers'));
    expect(listUsers.inputSchema.properties).not.toHaveProperty('q');
    expect(listUsers.inputSchema.properties).not.toHaveProperty('name');
    expect(listUsers.inputSchema.properties).not.toHaveProperty('email');
  });

  it('resolves a typed pseudonym before calling a user operation', async () => {
    /** @type {any[]} */
    const calls = [];
    const { client } = await connect({
      mode: 'pseudo_ref',
      callApi: async (op, args) => {
        calls.push({ operationId: op.operationId, args });
        return { status: 200, body: USER };
      },
    });
    const result = await client.callTool({
      name: 'getUser',
      arguments: { userId: 'pseudo:Person B' },
    });
    expect(calls[0].args.params.userId).toBe(USER_ID);
    expect(result.structuredContent.id).toBe('pseudo:Person B');
    expect(result.structuredContent).not.toHaveProperty('email');
  });

  it('returns temporary refs in ref-only mode and rejects pseudonym inputs', async () => {
    /** @type {any[]} */
    const calls = [];
    const { client } = await connect({
      mode: 'ref_only',
      callApi: async (op, args) => {
        calls.push(args);
        return { status: 200, body: USER };
      },
    });
    const bad = await client.callTool({
      name: 'getUser',
      arguments: { userId: 'pseudo:Person B' },
    });
    expect(bad.isError).toBe(true);
    expect(calls).toHaveLength(0);

    const good = await client.callTool({
      name: 'getUser',
      arguments: { userId: 'ref:' + 'A'.repeat(43) },
    });
    expect(calls[0].params.userId).toBe(USER_ID);
    expect(good.structuredContent.id).toBe('ref:' + 'A'.repeat(43));
    expect(good.structuredContent).not.toHaveProperty('email');
  });

  it('gives getMe in the restricted shape: self, no contact details', async () => {
    const restrictedMe = {
      user: {
        id: 'self',
        is_self: true,
        account_type: 'person',
        status: 'active',
        is_admin: false,
        groups: [],
      },
      identity_mode: 'ref_only',
    };
    const { client } = await connect({
      mode: 'ref_only',
      callApi: async () => ({ status: 200, body: restrictedMe }),
    });
    const result = await client.callTool({ name: 'getMe', arguments: {} });
    expect(result.structuredContent).toEqual(restrictedMe);
    expect(JSON.stringify(result)).not.toContain('person@example.org');
  });

  it('projects user identifiers in staged action previews', async () => {
    /** @type {any} */
    const state = {
      mode: 'commit-list',
      fixedTimeUntil: null,
      listLocked: false,
      commitList: [
        {
          id: 'stage-1',
          operationId: 'getUser',
          command: 'users get',
          summary: 'Get a user',
          params: { userId: USER_ID },
          stagedBy: { userId: USER_ID, email: 'private@example.org', label: 'OAuth' },
          stagedAt: '2026-01-01T00:00:00.000Z',
          // Staged by the restricted endpoint: the form the client used, and the label's subject.
          identity: {
            session: 'session-a',
            params: { userId: 'pseudo:Person B' },
            body: undefined,
            labels: { 'pseudo:Person B': SUBJECT },
          },
        },
      ],
    };
    const { client } = await connect({
      mode: 'pseudo_ref',
      state,
      callApi: async () => ({ status: 200, body: {} }),
    });
    const result = await client.callTool({ name: 'getCommitList', arguments: {} });
    const item = result.structuredContent.commitList[0];
    expect(item.params.userId).toBe('pseudo:Person B');
    // Restricted answers: stagedBy is always `MCP client` (docs/mcp-unlinkable-identities.md).
    expect(item.stagedBy).toEqual({ label: 'MCP client' });
    expect(JSON.stringify(item)).not.toContain(USER_ID);
    expect(JSON.stringify(item)).not.toContain('private@example.org');
  });

  it('does not pass identifying API error details through restricted modes', async () => {
    const { client } = await connect({
      mode: 'pseudo_ref',
      callApi: async () => {
        throw new ApiError(404, 'not_found', 'User person@example.org not found: ' + USER_ID);
      },
    });
    const result = await client.callTool({
      name: 'getUser',
      arguments: { userId: 'pseudo:Person B' },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(USER_ID);
    expect(JSON.stringify(result)).not.toContain('person@example.org');
  });

  it('mutative actions never execute directly when restricted mode is active and always queue', async () => {
    /** @type {any[]} */
    const executed = [];
    const fixedTimeUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    /** @type {any} */
    const state = {
      mode: 'commit-list',
      fixedTimeUntil, // Fixed-time window is active!
      listLocked: false,
      commitList: [],
    };
    const { client } = await connect({
      mode: 'pseudo_ref',
      state,
      callApi: async (op, args) => {
        // Reads for the checks are not execution.
        if (op.method !== 'get') executed.push({ op, args });
        return { status: 200, body: USER };
      },
    });

    const res = await client.callTool({
      name: 'updateUser',
      arguments: { userId: 'pseudo:Person B', body: { status: 'active' } },
    });

    expect(executed).toHaveLength(0); // NEVER executed directly!
    expect(res.structuredContent.staged).toBe(true);
    expect(state.commitList).toHaveLength(1);
    expect(state.commitList[0].params.userId).toBe(USER_ID);

    const execRes = await client.callTool({
      name: 'executeCommitList',
      arguments: {},
    });
    expect(execRes.isError).toBe(true);
    expect(execRes.content[0].text).toContain(
      'Executing staged actions is disabled for MCP in restricted identity mode',
    );
  });

  it('exposes ref in createUser and allows staging createUser with unlinked reference', async () => {
    const tools = mcpTools(spec, 'pseudo_ref');
    const createUserTool = /** @type {any} */ (tools.find((t) => t.name === 'createUser'));
    expect(createUserTool).toBeDefined();
    expect(createUserTool.inputSchema.properties.body.properties).toHaveProperty('ref');
    expect(createUserTool.inputSchema.properties.body.properties.ref.description).toContain(
      'pseudo:<label>',
    );

    /** @type {any} */
    const state = {
      mode: 'commit-list',
      fixedTimeUntil: null,
      listLocked: false,
      commitList: [],
    };
    const { client } = await connect({
      mode: 'pseudo_ref',
      state,
      callApi: async () => ({ status: 201, body: USER }),
    });

    const res = await client.callTool({
      name: 'createUser',
      arguments: {
        body: { ref: 'pseudo:Unlinked Person' },
      },
    });
    expect(res.structuredContent.staged).toBe(true);
    expect(state.commitList).toHaveLength(1);
    // The stored entry holds the subject, not the form the client wrote.
    expect(state.commitList[0].body.ref).toMatch(/^subject:[0-9a-f-]{36}$/);
    expect(state.commitList[0].identity.body.ref).toBe('pseudo:Unlinked Person');

    const errRes = await client.callTool({
      name: 'createUser',
      arguments: {
        body: { ref: 'pseudo:Linked Person' },
      },
    });
    expect(errRes.isError).toBe(true);
    expect(errRes.content[0].text).toContain('already linked');
  });
});
