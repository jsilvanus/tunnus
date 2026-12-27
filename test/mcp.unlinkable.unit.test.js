import { describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { clientOperations } from '../src/client/operations.js';
import {
  addMcpPseudonym,
  cleanPseudonymText,
  hashIdentitySession,
  listingHash,
  mapIdentitySchema,
  maskEarlierEntries,
  MASKED_REFERENCE_PREFIX,
  projectOperationOutput,
  scrubEmailAddresses,
} from '../src/mcp/identity.js';
import { mcpTools, restrictedView } from '../src/mcp/server.js';

describe('pseudonym text', () => {
  it('collapses spaces and trims, keeps non-ASCII letters', () => {
    expect(cleanPseudonymText('  Operator   1 ', 'pseudonym')).toBe('Operator 1');
    expect(cleanPseudonymText('Äiti Öljy', 'pseudonym')).toBe('Äiti Öljy');
  });

  it('refuses control characters, e-mail addresses, blanks and long text', () => {
    expect(() => cleanPseudonymText('Operator\n1', 'pseudonym')).toThrow('control characters');
    expect(() => cleanPseudonymText('Operator\t1', 'pseudonym')).toThrow('control characters');
    expect(() => cleanPseudonymText('ops@example.org', 'pseudonym')).toThrow('e-mail address');
    expect(() => cleanPseudonymText('   ', 'pseudonym')).toThrow('1 to 100');
    expect(() => cleanPseudonymText('x'.repeat(101), 'pseudonym')).toThrow('1 to 100');
  });

  it('allows at most ten spoken forms, checked before the database is used', async () => {
    /** @type {any} */
    const pool = {
      connect() {
        throw new Error('no database in this test');
      },
    };
    await expect(
      addMcpPseudonym(pool, {
        ownerUserId: '11111111-1111-4111-8111-111111111111',
        subjectId: '22222222-2222-4222-8222-222222222222',
        pseudonym: 'Operator 1',
        spokenForms: Array.from({ length: 11 }, (_, i) => `form ${i}`),
      }),
    ).rejects.toThrow('At most 10 spoken forms');
    await expect(
      addMcpPseudonym(pool, {
        ownerUserId: '11111111-1111-4111-8111-111111111111',
        subjectId: '22222222-2222-4222-8222-222222222222',
        pseudonym: 'Operator 1',
        spokenForms: ['ok', 'bad\nform'],
      }),
    ).rejects.toThrow('control characters');
  });
});

describe('the e-mail backstop', () => {
  it('replaces an address in any string, but not a pseudo: value', () => {
    expect(
      scrubEmailAddresses({
        a: 'mail anna.a@example.org now',
        b: ['pseudo:Operator 1'],
        c: { d: 'plain' },
      }),
    ).toEqual({ a: 'mail redacted now', b: ['pseudo:Operator 1'], c: { d: 'plain' } });
  });
});

describe('session and listing hashes', () => {
  it('hashes a session key to sha256 hex, deterministically', () => {
    expect(hashIdentitySession('abc')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashIdentitySession('abc')).toBe(hashIdentitySession('abc'));
    expect(hashIdentitySession('abc')).not.toBe(hashIdentitySession('abd'));
  });

  it('orders a listing by a hash that depends on the seed', () => {
    const id = '33333333-3333-4333-8333-333333333333';
    expect(listingHash('0'.repeat(32), id)).toMatch(/^[0-9a-f]{64}$/);
    expect(listingHash('0'.repeat(32), id)).not.toBe(listingHash('1'.repeat(32), id));
  });
});

describe('input mapping', () => {
  /** @type {(value: string, options?: any) => Promise<any>} */
  const convert = async (value, options) => ({ value, options });

  it('maps a user reference and leaves a plain e-mail address in an address field alone', async () => {
    const emailSchema = {
      description: 'address or label',
      oneOf: [
        { type: 'string', format: 'email' },
        {
          type: 'string',
          pattern: '^(pseudo:[^\\r\\n]{1,100}|ref:[A-Za-z0-9_-]+)$',
          'x-tunnus-user-reference': 'allow_unlinked',
        },
      ],
    };
    expect(await mapIdentitySchema('anna@example.org', emailSchema, convert)).toBe(
      'anna@example.org',
    );
    expect(await mapIdentitySchema('pseudo:Operator 1', emailSchema, convert)).toEqual({
      value: 'pseudo:Operator 1',
      options: { allowUnlinked: true },
    });
  });

  it('resolves every value of a plain user reference schema', async () => {
    const userRef = { 'x-tunnus-user-reference': true, type: 'string' };
    expect(await mapIdentitySchema('anna@example.org', userRef, convert)).toEqual({
      value: 'anna@example.org',
      options: { allowUnlinked: false },
    });
  });
});

describe('projection', () => {
  const userSchema = {
    'x-tunnus-user-record': true,
    type: 'object',
    properties: {
      id: { type: 'string' },
      email: { type: 'string' },
      display_name: { type: 'string' },
      status: { type: 'string' },
      is_admin: { type: 'boolean' },
      account_type: { type: 'string' },
      last_login_at: { type: ['string', 'null'] },
      groups: { type: 'array', items: { type: 'string' } },
    },
  };
  const user = {
    id: '44444444-4444-4444-8444-444444444444',
    email: 'anna.a@example.org',
    display_name: 'Anna Alpha',
    status: 'active',
    is_admin: false,
    account_type: 'person',
    last_login_at: '2026-01-01T00:00:00.000Z',
    groups: ['user', 'staff'],
  };

  it('builds a listed user from an allow list, with the form the caller is given', async () => {
    const op = {
      operationId: 'listUsers',
      listing: true,
      responseSchema: {
        type: 'object',
        properties: { items: { type: 'array', items: userSchema } },
      },
    };
    const out = await projectOperationOutput(
      op,
      { items: [user], next_cursor: null },
      {
        represent: async () => 'ref:abc',
        ownerUserId: '11111111-1111-4111-8111-111111111111',
      },
    );
    expect(out).toEqual({
      items: [
        {
          id: 'ref:abc',
          account_type: 'person',
          status: 'active',
          is_admin: false,
          has_signed_in: true,
        },
      ],
      next_cursor: null,
    });
  });

  it('shows a labelled person as id, status and groups only', async () => {
    const op = { operationId: 'getUser', listing: false, responseSchema: userSchema };
    const out = await projectOperationOutput(op, user, {
      represent: async () => 'pseudo:Operator 1',
      ownerUserId: '11111111-1111-4111-8111-111111111111',
    });
    expect(out).toEqual({ id: 'pseudo:Operator 1', status: 'active', groups: ['user', 'staff'] });
  });

  it('shows the owner as self with is_self', async () => {
    const op = { operationId: 'getUser', listing: false, responseSchema: userSchema };
    const out = await projectOperationOutput(
      op,
      { ...user, id: user.id },
      {
        represent: async () => 'self',
        ownerUserId: user.id,
      },
    );
    expect(out).toMatchObject({ id: 'self', is_self: true, groups: ['user', 'staff'] });
    expect(out).not.toHaveProperty('email');
  });
});

describe('a reference list is one id per person', () => {
  it('keeps two forms of one person once after they convert', async () => {
    const schema = {
      type: 'object',
      properties: {
        members: {
          type: 'array',
          items: { type: 'string', 'x-tunnus-user-reference': true },
        },
      },
    };
    const out = await mapIdentitySchema(
      { members: ['pseudo:Operator 1', 'ref:abc'] },
      schema,
      async () => 'same-id',
    );
    expect(out.members).toEqual(['same-id']);
  });
});

describe('checks do not join (masking of earlier entries)', () => {
  const spec = loadSpec();
  const opOf = (/** @type {string} */ id) =>
    clientOperations(spec).find((op) => op.operationId === id);
  const SUBJECT = '11111111-1111-4111-8111-111111111111';
  /** @param {string} userId @param {any} identity */
  const entry = (userId, identity) => ({
    id: `e-${userId}`,
    operationId: 'deleteUser',
    params: { userId },
    identity,
  });

  it('masks an earlier reference of another session, and keeps the same form of the same session', () => {
    const earlierRef = entry('U-1', {
      session: 'other',
      params: { userId: 'ref:h1' },
      body: undefined,
      labels: {},
    });
    const sameRef = entry('U-2', {
      session: 'mine',
      params: { userId: 'ref:h2' },
      body: undefined,
      labels: {},
    });
    const newEntry = {
      operationId: 'deleteUser',
      identity: { session: 'mine', params: { userId: 'ref:h2' }, body: undefined, labels: {} },
    };
    const [masked, kept] = maskEarlierEntries([earlierRef, sameRef], newEntry, opOf);
    expect(masked.params.userId).toMatch(new RegExp(`^${MASKED_REFERENCE_PREFIX}\\d+$`));
    expect(kept.params.userId).toBe('U-2');
    expect(masked.id).toBe(earlierRef.id);
  });

  it('masks an entry staged in open mode (no identity), and keeps the count and order', () => {
    const openEntry = { id: 'o-1', operationId: 'deleteUser', params: { userId: 'U-9' } };
    const newEntry = {
      operationId: 'deleteUser',
      identity: {
        session: 'mine',
        params: { userId: 'pseudo:Operator 1' },
        body: undefined,
        labels: { 'pseudo:Operator 1': SUBJECT },
      },
    };
    const out = maskEarlierEntries([openEntry], newEntry, opOf);
    expect(out).toHaveLength(1);
    expect(out[0].params.userId).toMatch(/^ref:masked_\d+$/);
  });

  it('keeps a label only when it points at the same subject as the new entry', () => {
    const earlier = entry('U-3', {
      session: 'mine',
      params: { userId: 'pseudo:Operator 1' },
      body: undefined,
      labels: { 'pseudo:Operator 1': SUBJECT },
    });
    const newEntry = {
      operationId: 'deleteUser',
      identity: {
        session: 'mine',
        params: { userId: 'pseudo:Operator 1' },
        body: undefined,
        labels: { 'pseudo:Operator 1': 'other-subject' },
      },
    };
    const [out] = maskEarlierEntries([earlier], newEntry, opOf);
    expect(out.params.userId).toMatch(/^ref:masked_\d+$/);
  });
});

describe('restricted views of staged entries', () => {
  const spec = loadSpec();
  const op = clientOperations(spec).find((o) => o.operationId === 'updateUser');
  const item = {
    id: 'c-1',
    operationId: 'updateUser',
    stagedAt: '2026-01-01T00:00:00.000Z',
    params: { userId: '22222222-2222-4222-8222-222222222222' },
    body: { title: 'Secret' },
    identity: {
      session: 'mine',
      params: { userId: 'pseudo:Operator 1' },
      body: { title: 'Secret' },
      labels: { 'pseudo:Operator 1': 'subj-1' },
    },
  };

  it('shows a label only in pseudo_ref, while it still points at the same subject', () => {
    const current = new Map([['pseudo:Operator 1', 'subj-1']]);
    const view = restrictedView(item, {
      mode: 'pseudo_ref',
      sessionHash: 'mine',
      currentLabels: current,
      op,
    });
    expect(view.params.userId).toBe('pseudo:Operator 1');
    expect(view.stagedBy).toEqual({ label: 'MCP client' });
    expect(view.body.title).toBe('redacted');
    const ref = restrictedView(item, {
      mode: 'ref_only',
      sessionHash: 'mine',
      currentLabels: current,
      op,
    });
    expect(ref.params.userId).toBe('redacted');
  });

  it('redacts a label that moved, and a reference of another session', () => {
    const moved = restrictedView(item, {
      mode: 'pseudo_ref',
      sessionHash: 'mine',
      currentLabels: new Map([['pseudo:Operator 1', 'subj-2']]),
      op,
    });
    expect(moved.params.userId).toBe('redacted');
    const other = restrictedView(
      { ...item, identity: { ...item.identity, params: { userId: 'ref:h' } } },
      { mode: 'pseudo_ref', sessionHash: 'someone-else', currentLabels: new Map(), op },
    );
    expect(other.params.userId).toBe('redacted');
  });

  it('shows every reference as redacted for an entry without identity', () => {
    const view = restrictedView(
      {
        id: 'o-1',
        operationId: 'updateUser',
        params: { userId: 'U-1' },
        body: { email: 'a@example.org' },
      },
      { mode: 'pseudo_ref', sessionHash: 'mine', currentLabels: new Map(), op },
    );
    expect(view.params.userId).toBe('redacted');
    expect(JSON.stringify(view)).not.toContain('a@example.org');
  });
});

describe('tool descriptions in restricted modes', () => {
  const spec = loadSpec();
  const byName = (/** @type {string} */ mode) =>
    new Map(mcpTools(spec, mode).map((tool) => [tool.name, tool]));

  it('names self and the exact values in pseudo_ref for an operation that takes a person', () => {
    const tool = byName('pseudo_ref').get('deleteUser');
    expect(tool?.description).toContain(
      'People are `self`, an exact value from listPseudonyms, or a ref:<handle> from this session. Never use names, e-mail addresses or ids.',
    );
  });

  it('names self and no listPseudonyms part in ref_only', () => {
    const tool = byName('ref_only').get('deleteUser');
    expect(tool?.description).toContain(
      'People are `self` or a ref:<handle> from this session. Never use names, e-mail addresses or ids.',
    );
    expect(tool?.description).not.toContain('listPseudonyms');
  });

  it('gives an operation without a person its summary only', () => {
    const tool = byName('pseudo_ref').get('getGroup');
    const op = clientOperations(spec).find((o) => o.operationId === 'getGroup');
    expect(tool?.description).toBe(op?.summary);
  });
});
