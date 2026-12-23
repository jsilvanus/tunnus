import { describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { ApiError } from '../src/client/http.js';
import { checkEntries } from '../src/mcp/checks.js';
import { reasonText } from '../src/mcp/reasons.js';

const spec = loadSpec();

/** The English text of each reason (the MCP and CLI wording). @param {any[]} list */
const en = (list) => list.map((r) => reasonText(r));

const ALICE = '00000000-0000-4000-8000-00000000000a';
const BOB = '00000000-0000-4000-8000-00000000000b';
const BOT = '00000000-0000-4000-8000-00000000000c';

/**
 * A small in-memory stand-in for the read operations the checks use. Groups get ids 1, 2, ... in the
 * order of `seed.groups`; `getGroup` takes a name or an id.
 * @param {{ users?: any[], groups?: string[], memberships?: Record<string, string[]>, clients?: string[], services?: string[], keys?: string[], rules?: number[], rulesEndless?: boolean, invitations?: string[] }} [seed]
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
        const index = groupNames.findIndex((g) => g === ref);
        const byId = groupNames.findIndex((_, i) => String(i + 1) === ref);
        const at = index >= 0 ? index : byId;
        return at >= 0 ? { status: 200, body: { id: at + 1, name: groupNames[at] } } : notFound();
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
        if (seed.rulesEndless) return { status: 200, body: { items: [], next_cursor: 'more' } };
        return {
          status: 200,
          body: { items: (seed.rules ?? []).map((id) => ({ id })) },
        };
      case 'listInvitations':
        return {
          status: 200,
          body: { items: (seed.invitations ?? []).map((id) => ({ id })), next_cursor: null },
        };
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
    expect(en(checks[1].reasons)).toEqual(['Group choir is deleted by #1']);
  });

  it('rejects creating a group that exists, and a second create of one a list just made', async () => {
    const { callApi } = fakeApi();
    const exists = await checkEntries([entry('createGroup', { body: { name: 'choir' } })], {
      spec,
      callApi,
    });
    expect(en(exists[0].reasons)).toEqual(['Group choir already exists']);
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
    expect(en(add.reasons)).toEqual(['The user is already a member of this group']);
    expect(en(remove.reasons)).toEqual(['The user is not a member of this group']);
  });

  it('rejects a body the schema refuses (a group name with a space)', async () => {
    const { callApi } = fakeApi();
    const [check] = await checkEntries([entry('createGroup', { body: { name: 'bad name' } })], {
      spec,
      callApi,
    });
    expect(check.ok).toBe(false);
    expect(en(check.reasons)[0]).toMatch(/^The body does not match the API schema/);
  });

  it('rejects an unknown user without naming the reference', async () => {
    const missing = '00000000-0000-4000-8000-0000000000ff';
    const { callApi } = fakeApi();
    const [check] = await checkEntries(
      [entry('grantMembership', { params: { userId: missing, groupId: 'choir' } })],
      { spec, callApi },
    );
    expect(check.ok).toBe(false);
    expect(en(check.reasons)).toEqual(['The user does not exist']);
    expect(JSON.stringify(check)).not.toContain(missing);
  });

  it('refuses an agent a group membership', async () => {
    const { callApi } = fakeApi();
    const [check] = await checkEntries(
      [entry('grantMembership', { params: { userId: BOT, groupId: 'choir' } })],
      { spec, callApi },
    );
    expect(en(check.reasons)).toEqual(['An agent account cannot be given a group membership']);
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
    expect(en(check.reasons)).toEqual(['A user with this address already exists']);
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
    expect(en(checks[0].reasons)).toEqual(['Signing key not found']);
    expect(checks[1].ok).toBe(true);
    expect(checks[2].ok).toBe(true);
    expect(en(checks[3].reasons)).toEqual([
      'This group rule was already deleted by an earlier entry',
    ]);
    expect(en(checks[4].reasons)).toEqual(['Group rule not found']);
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
    expect(en(checks[1].reasons)).toEqual(['The OIDC client does not exist']);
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

describe('checks follow what the list does, not names', () => {
  const GROUP_ALICE = { [ALICE]: ['choir'] };

  it('takes createService ids from the body: two services, and create then update of one', async () => {
    const { callApi } = fakeApi();
    const base = { name: 'N', type: 'events', venue: 'v', endpoint_url: 'https://x.example/a' };
    const checks = await checkEntries(
      [
        entry('createService', { params: {}, body: { ...base, id: 'svc-one' } }),
        entry('createService', { params: {}, body: { ...base, id: 'svc-two' } }),
        entry('updateService', { params: { serviceId: 'svc-one' }, body: { name: 'M' } }),
        entry('createService', { params: {}, body: { ...base, id: 'svc-one' } }),
      ],
      { spec, callApi },
    );
    expect(checks[0].ok).toBe(true);
    expect(checks[1].ok).toBe(true);
    expect(checks[2].ok).toBe(true);
    expect(checks[2].dependsOn).toEqual([0]);
    expect(checks[3].ok).toBe(false);
    expect(en(checks[3].reasons)).toEqual(['The discovery service already exists']);
  });

  it('follows a group renamed by an earlier entry, by its new name and by its id', async () => {
    const { callApi } = fakeApi({ memberships: GROUP_ALICE });
    const checks = await checkEntries(
      [
        entry('updateGroup', { params: { groupId: 'choir' }, body: { name: 'chorus' } }),
        entry('grantMembership', { params: { userId: BOB, groupId: 1 } }),
        entry('revokeMembership', { params: { userId: ALICE, groupId: 'chorus' } }),
      ],
      { spec, callApi },
    );
    expect(checks[1].ok).toBe(true);
    expect(checks[2].ok).toBe(true);
  });

  it('refuses a revoke of a group the list deleted and created again (its memberships went with it)', async () => {
    const { callApi } = fakeApi({ memberships: GROUP_ALICE });
    const checks = await checkEntries(
      [
        entry('deleteGroup', { params: { groupId: 'choir' } }),
        entry('createGroup', { body: { name: 'choir' } }),
        entry('revokeMembership', { params: { userId: ALICE, groupId: 'choir' } }),
      ],
      { spec, callApi },
    );
    expect(checks[1].ok).toBe(true);
    expect(checks[2].ok).toBe(false);
    expect(en(checks[2].reasons)).toEqual(['The user is not a member of this group']);
  });

  it('reflects an address changed by an earlier updateUser, and no longer accepts the old one', async () => {
    const { callApi } = fakeApi();
    const checks = await checkEntries(
      [
        entry('updateUser', { params: { userId: ALICE }, body: { email: 'new@example.org' } }),
        entry('grantMembership', { params: { userId: 'new@example.org', groupId: 'choir' } }),
        entry('grantMembership', { params: { userId: 'alice@example.org', groupId: 'choir' } }),
      ],
      { spec, callApi },
    );
    expect(checks[1].ok).toBe(true);
    expect(checks[1].dependsOn).toEqual([0]);
    expect(checks[2].ok).toBe(false);
    expect(en(checks[2].reasons)).toEqual(['The user does not exist']);
  });

  it('allows a revoke for a user the list created: its default groups are not exposed', async () => {
    const { callApi } = fakeApi();
    const checks = await checkEntries(
      [
        entry('createUser', { body: { email: 'newbie@example.org', account_type: 'person' } }),
        entry('revokeMembership', { params: { userId: 'newbie@example.org', groupId: 'choir' } }),
      ],
      { spec, callApi },
    );
    expect(checks[1].ok).toBe(true);
  });

  it('resolves a digit-only name as a name when no group has that id', async () => {
    const { callApi } = fakeApi({ groups: ['choir', '2024'] });
    const checks = await checkEntries(
      [entry('grantMembership', { params: { userId: ALICE, groupId: '2024' } })],
      { spec, callApi },
    );
    expect(checks[0].ok).toBe(true);
  });

  it('does not take a group name that is a digit string for an existing group id', async () => {
    const { callApi } = fakeApi();
    const checks = await checkEntries([entry('createGroup', { body: { name: '1' } })], {
      spec,
      callApi,
    });
    expect(checks[0].ok).toBe(true);
  });

  it('allows a pseudo: reference this module cannot resolve, because the API decides at run time', async () => {
    const { callApi } = fakeApi();
    const checks = await checkEntries(
      [entry('grantMembership', { params: { userId: 'pseudo:Kalle', groupId: 'choir' } })],
      { spec, callApi },
    );
    expect(checks[0]).toEqual({ ok: true, reasons: [], dependsOn: [] });
  });

  it('answers unknown, not missing, when the list of rules was cut short by the page limit', async () => {
    const { callApi } = fakeApi({ rulesEndless: true });
    const checks = await checkEntries([entry('deleteGroupRule', { params: { ruleId: 5 } })], {
      spec,
      callApi,
    });
    expect(checks[0].ok).toBe(true);
  });

  it('gives a neutral reason for a duplicate address in restricted modes', async () => {
    const { callApi } = fakeApi();
    const [open] = await checkEntries(
      [entry('createUser', { body: { email: 'alice@example.org', account_type: 'person' } })],
      { spec, callApi },
    );
    expect(en(open.reasons)).toEqual(['A user with this address already exists']);
    // Restricted modes do not refuse a taken address: whether it has an account is not said. The
    // entry stages; the Changes page (not neutral) shows the conflict.
    const [neutral] = await checkEntries(
      [entry('createUser', { body: { email: 'alice@example.org', account_type: 'person' } })],
      { spec, callApi, neutral: true },
    );
    expect(neutral.ok).toBe(true);
    expect(en(neutral.reasons)).toEqual([]);
  });

  it('does not refuse an address change onto a taken address in neutral mode', async () => {
    const { callApi } = fakeApi();
    const body = { email: 'alice@example.org' };
    const [open] = await checkEntries([entry('updateUser', { params: { userId: BOB }, body })], {
      spec,
      callApi,
    });
    expect(en(open.reasons)).toEqual(['A user with this address already exists']);
    const [neutral] = await checkEntries([entry('updateUser', { params: { userId: BOB }, body })], {
      spec,
      callApi,
      neutral: true,
    });
    expect(neutral.ok).toBe(true);
  });

  it('rejects a rule without a source or implied group, and a rule from a group to itself', async () => {
    const { callApi } = fakeApi();
    const checks = await checkEntries(
      [
        entry('createGroupRule', { body: { source_groups: [], implied_group: 'choir' } }),
        entry('createGroupRule', { body: { source_group: 'choir', implied_groups: [] } }),
        entry('createGroupRule', { body: { source_group: 'choir', implied_group: 'choir' } }),
      ],
      { spec, callApi },
    );
    expect(en(checks[0].reasons)).toContain('The rule needs a source group');
    expect(en(checks[1].reasons)).toContain('The rule needs an implied group');
    expect(en(checks[2].reasons)).toContain('The source and implied groups cannot be the same');
  });
});

describe('checks: a live record wins over a deleted one, and reasons name the entry', () => {
  it('an address a deleted user held, now taken by a live user, can be granted to', async () => {
    // grant A to choir; delete B (who held bob@); A takes bob@; grant bob@ to staff: must pass.
    const { callApi } = fakeApi({ groups: ['choir', 'staff'] });
    const checks = await checkEntries(
      [
        entry('grantMembership', { params: { userId: ALICE, groupId: 'choir' } }),
        entry('deleteUser', { params: { userId: BOB } }),
        entry('updateUser', { params: { userId: ALICE }, body: { email: 'bob@example.org' } }),
        entry('grantMembership', { params: { userId: 'bob@example.org', groupId: 'staff' } }),
      ],
      { spec, callApi },
    );
    expect(checks.map((c) => en(c.reasons))).toEqual([[], [], [], []]);
  });

  it("a group renamed onto a deleted group's name can be granted to", async () => {
    const { callApi } = fakeApi({ groups: ['choir', 'staff'] });
    const checks = await checkEntries(
      [
        entry('grantMembership', { params: { userId: ALICE, groupId: 'staff' } }),
        entry('deleteGroup', { params: { groupId: 'choir' } }),
        entry('updateGroup', { params: { groupId: 'staff' }, body: { name: 'choir' } }),
        entry('grantMembership', { params: { userId: BOB, groupId: 'choir' } }),
      ],
      { spec, callApi },
    );
    expect(checks.map((c) => en(c.reasons))).toEqual([[], [], [], []]);
  });

  it('says which entry deleted the user or group, by its number', async () => {
    const { callApi } = fakeApi();
    const [user] = await checkEntries(
      [
        entry('deleteUser', { params: { userId: BOB } }),
        entry('grantMembership', { params: { userId: BOB, groupId: 'choir' } }),
      ],
      { spec, callApi },
    );
    expect(en(user.reasons)).toEqual([]);
    const [, granted] = await checkEntries(
      [
        entry('deleteUser', { params: { userId: BOB } }),
        entry('grantMembership', { params: { userId: BOB, groupId: 'choir' } }),
      ],
      { spec, callApi },
    );
    expect(en(granted.reasons)).toEqual(['The user is deleted by #1']);
    expect(granted.dependsOn).toEqual([0]);
    const [, groupGone] = await checkEntries(
      [
        entry('deleteGroup', { params: { groupId: 'choir' } }),
        entry('grantMembership', { params: { userId: ALICE, groupId: 'choir' } }),
      ],
      { spec, callApi },
    );
    expect(en(groupGone.reasons)).toEqual(['Group choir is deleted by #1']);
  });

  it('numbers the entries as the caller gives them (numberOf)', async () => {
    const { callApi } = fakeApi();
    const [, granted] = await checkEntries(
      [
        entry('deleteUser', { params: { userId: BOB } }),
        entry('grantMembership', { params: { userId: BOB, groupId: 'choir' } }),
      ],
      { spec, callApi, numberOf: (index) => index + 10 },
    );
    expect(en(granted.reasons)).toEqual(['The user is deleted by #10']);
  });

  it('matches an invitation id in any letter case', async () => {
    const id = '00000000-0000-4000-8000-0000000000ff';
    const { callApi } = fakeApi({ invitations: [id] });
    const [same] = await checkEntries(
      [entry('revokeInvitation', { params: { invitationId: id.toUpperCase() } })],
      { spec, callApi },
    );
    expect(en(same.reasons)).toEqual([]);
    const [missing] = await checkEntries(
      [
        entry('revokeInvitation', {
          params: { invitationId: '00000000-0000-4000-8000-0000000000ee' },
        }),
      ],
      { spec, callApi },
    );
    expect(en(missing.reasons)).toEqual(['Invitation not found']);
  });

  it('marks every read it makes as internal, so the API does not audit it', async () => {
    /** @type {any[]} */
    const args = [];
    const { callApi: inner } = fakeApi();
    /** @type {typeof inner} */
    const callApi = async (op, a) => {
      args.push(a);
      return inner(op, a);
    };
    await checkEntries(
      [entry('grantMembership', { params: { userId: ALICE, groupId: 'choir' } })],
      {
        spec,
        callApi,
      },
    );
    expect(args.length).toBeGreaterThan(0);
    for (const a of args) expect(a.internal).toBe(true);
  });
});
