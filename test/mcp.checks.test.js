import { describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { ApiError } from '../src/client/http.js';
import { checkEntries } from '../src/mcp/checks.js';

const spec = loadSpec();

const ALICE = '00000000-0000-4000-8000-00000000000a';
const BOB = '00000000-0000-4000-8000-00000000000b';
const BOT = '00000000-0000-4000-8000-00000000000c';

/**
 * A small in-memory stand-in for the read operations the checks use.
 * @param {{ users?: any[], groups?: string[], memberships?: Record<string, string[]>, clients?: string[], services?: string[], keys?: string[], rules?: number[] }} [seed]
 */
function fakeApi(seed = {}) {
  const users = seed.users ?? [
    {
      id: ALICE,
      email: 'alice@example.org',
      display_name: 'Alice Private',
      account_type: 'person',
    },
    { id: BOB, email: 'bob@example.org', display_name: 'Bob Private', account_type: 'person' },
    { id: BOT, email: 'bot@agents.invalid', display_name: 'Bot', account_type: 'agent' },
  ];
  const groupNames = seed.groups ?? ['choir'];
  const memberships = seed.memberships ?? {};
  /** @type {string[]} */
  const calls = [];
  /** @type {(op: any, args: { params: Record<string, unknown> }) => Promise<{ status: number, body: any }>} */
  const callApi = async (op, { params }) => {
    calls.push(op.operationId);
    const notFound = () => {
      throw new ApiError(404, 'not_found', 'Not found');
    };
    const findUser = (/** @type {string} */ ref) =>
      users.find((u) => u.id === ref || u.email === ref.toLowerCase());
    switch (op.operationId) {
      case 'getUser': {
        const u = findUser(String(params.userId));
        return u ? { status: 200, body: u } : notFound();
      }
      case 'listUserGroups': {
        const u = findUser(String(params.userId));
        if (!u) return notFound();
        const names = memberships[u.id] ?? [];
        return { status: 200, body: { items: names.map((group_name) => ({ group_name })) } };
      }
      case 'getGroup': {
        const ref = String(params.groupId);
        const name = groupNames.find((g) => g === ref);
        return name ? { status: 200, body: { id: 1, name } } : notFound();
      }
      case 'getClient': {
        return (seed.clients ?? []).includes(String(params.clientId))
          ? { status: 200, body: { client_id: params.clientId } }
          : notFound();
      }
      case 'getService': {
        return (seed.services ?? []).includes(String(params.serviceId))
          ? { status: 200, body: { id: params.serviceId } }
          : notFound();
      }
      case 'listKeys':
        return { status: 200, body: { items: (seed.keys ?? []).map((kid) => ({ kid })) } };
      case 'listGroupRules':
        return {
          status: 200,
          body: { items: (seed.rules ?? []).map((id) => ({ id })) },
        };
      case 'listInvitations':
        return { status: 200, body: { items: [], next_cursor: null } };
      default:
        throw new Error(`unexpected read ${op.operationId}`);
    }
  };
  return { callApi, calls };
}

/** @param {string} operationId @param {Record<string, any>} [fields] */
const entry = (operationId, fields = {}) => ({
  id: `c-${Math.random().toString(36).slice(2, 8)}`,
  operationId,
  params: fields.params ?? {},
  body: fields.body,
});

describe('checks over the live API and the entries before', () => {
  it('accepts a grant into a group the entry before creates', async () => {
    const { callApi } = fakeApi();
    const checks = await checkEntries(
      [
        entry('createGroup', { body: { name: 'new-choir' } }),
        entry('grantMembership', { params: { userId: ALICE, groupId: 'new-choir' } }),
      ],
      { spec, callApi },
    );
    expect(checks[0]).toEqual({ ok: true, reasons: [], dependsOn: [] });
    expect(checks[1].ok).toBe(true);
    expect(checks[1].dependsOn).toEqual([0]);
  });

  it('rejects a grant into a group an earlier entry deletes', async () => {
    const { callApi } = fakeApi();
    const checks = await checkEntries(
      [
        entry('deleteGroup', { params: { groupId: 'choir' } }),
        entry('grantMembership', { params: { userId: ALICE, groupId: 'choir' } }),
      ],
      { spec, callApi },
    );
    expect(checks[0].ok).toBe(true);
    expect(checks[1].ok).toBe(false);
    expect(checks[1].reasons).toEqual(['Group choir does not exist']);
  });

  it('rejects creating a group that exists, and a second create of one a list just made', async () => {
    const { callApi } = fakeApi();
    const exists = await checkEntries([entry('createGroup', { body: { name: 'choir' } })], {
      spec,
      callApi,
    });
    expect(exists[0].reasons).toEqual(['Group choir already exists']);
    const twice = await checkEntries(
      [
        entry('createGroup', { body: { name: 'fresh' } }),
        entry('createGroup', { body: { name: 'fresh' } }),
      ],
      { spec, callApi },
    );
    expect(twice.map((c) => c.ok)).toEqual([true, false]);
  });

  it('rejects adding an existing member and removing a missing one', async () => {
    const { callApi } = fakeApi({ memberships: { [ALICE]: ['choir'] } });
    const [add, remove] = await checkEntries(
      [
        entry('grantMembership', { params: { userId: ALICE, groupId: 'choir' } }),
        entry('revokeMembership', { params: { userId: BOB, groupId: 'choir' } }),
      ],
      { spec, callApi },
    );
    expect(add.reasons).toEqual(['The user is already a member of this group']);
    expect(remove.reasons).toEqual(['The user is not a member of this group']);
  });

  it('rejects a body the schema refuses (a group name with a space)', async () => {
    const { callApi } = fakeApi();
    const [check] = await checkEntries([entry('createGroup', { body: { name: 'bad name' } })], {
      spec,
      callApi,
    });
    expect(check.ok).toBe(false);
    expect(check.reasons[0]).toMatch(/^The body does not match the API schema/);
  });

  it('rejects an unknown user without naming the reference', async () => {
    const missing = '00000000-0000-4000-8000-0000000000ff';
    const { callApi } = fakeApi();
    const [check] = await checkEntries(
      [entry('grantMembership', { params: { userId: missing, groupId: 'choir' } })],
      { spec, callApi },
    );
    expect(check.ok).toBe(false);
    expect(check.reasons).toEqual(['The user does not exist']);
    expect(JSON.stringify(check)).not.toContain(missing);
  });

  it('refuses an agent a group membership', async () => {
    const { callApi } = fakeApi();
    const [check] = await checkEntries(
      [entry('grantMembership', { params: { userId: BOT, groupId: 'choir' } })],
      { spec, callApi },
    );
    expect(check.reasons).toEqual(['An agent account cannot be given a group membership']);
  });

  it('lets a grant follow a user the entry before creates, by address', async () => {
    const { callApi } = fakeApi();
    const checks = await checkEntries(
      [
        entry('createUser', { body: { email: 'new.person@example.org', display_name: 'X' } }),
        entry('grantMembership', {
          params: { userId: 'new.person@example.org', groupId: 'choir' },
        }),
      ],
      { spec, callApi },
    );
    expect(checks[0].ok).toBe(true);
    expect(checks[1].ok).toBe(true);
    expect(checks[1].dependsOn).toEqual([0]);
  });

  it('rejects a second createUser for an address that exists', async () => {
    const { callApi } = fakeApi();
    const [check] = await checkEntries(
      [entry('createUser', { body: { email: 'alice@example.org' } })],
      { spec, callApi },
    );
    expect(check.reasons).toEqual(['A user with this address already exists']);
  });

  it('checks key retirement and group rules against the live lists and earlier entries', async () => {
    const { callApi } = fakeApi({ keys: ['k1'], rules: [7] });
    const checks = await checkEntries(
      [
        entry('retireKey', { params: { kid: 'nope' } }),
        entry('retireKey', { params: { kid: 'k1' } }),
        entry('deleteGroupRule', { params: { ruleId: 7 } }),
        entry('deleteGroupRule', { params: { ruleId: 7 } }),
        entry('deleteGroupRule', { params: { ruleId: 9 } }),
      ],
      { spec, callApi },
    );
    expect(checks[0].reasons).toEqual(['Signing key not found']);
    expect(checks[1].ok).toBe(true);
    expect(checks[2].ok).toBe(true);
    expect(checks[3].reasons).toEqual(['This group rule was already deleted by an earlier entry']);
    expect(checks[4].reasons).toEqual(['Group rule not found']);
  });

  it('checks clients and services for existence', async () => {
    const { callApi } = fakeApi({ clients: ['app-a'], services: ['svc-a'] });
    const checks = await checkEntries(
      [
        entry('updateClient', { params: { clientId: 'app-a' }, body: { client_name: 'A' } }),
        entry('updateClient', { params: { clientId: 'app-b' }, body: { client_name: 'B' } }),
        entry('createService', {
          params: { serviceId: 'svc-a' },
          body: {
            id: 'svc-a',
            name: 'A',
            type: 'events',
            venue: 'v',
            endpoint_url: 'https://example.org/x',
          },
        }),
        entry('putClient', { params: { clientId: 'app-c' }, body: { client_name: 'C' } }),
        entry('updateClient', { params: { clientId: 'app-c' }, body: { client_name: 'C2' } }),
      ],
      { spec, callApi },
    );
    expect(checks[0].ok).toBe(true);
    expect(checks[1].reasons).toEqual(['The OIDC client does not exist']);
    expect(checks[2].ok).toBe(false);
    expect(checks[4].ok).toBe(true);
    expect(checks[4].dependsOn).toEqual([3]);
  });

  it('a selection checked on its own cannot see an entry that is not in it', async () => {
    const { callApi } = fakeApi();
    const [alone] = await checkEntries(
      [entry('grantMembership', { params: { userId: ALICE, groupId: 'later' } })],
      { spec, callApi },
    );
    expect(alone.ok).toBe(false);
  });
});
