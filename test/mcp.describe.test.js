import { describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { clientOperations } from '../src/client/operations.js';
import { LOCALES, messageKeys, t } from '../src/i18n.js';
import { canonicalJson, entryHash, parseSelection, selectionValue } from '../src/mcp/entries.js';
import {
  describeEntry,
  quoteText,
  restrictedText,
  SENTENCE_BUILDERS,
  sentencesFor,
} from '../src/mcp/describe.js';

const spec = loadSpec();
const mutativeMcpOps = clientOperations(spec).filter((op) => op.mutative && op.mcp);

const UUID = '00000000-0000-4000-8000-0000000000aa';
const EMAIL = 'someone.private@example.org';
const NAME = 'Private Person';

describe('every mutative MCP operation has a readable sentence', () => {
  it('has a builder for each one (a new operation without one fails here)', () => {
    expect(mutativeMcpOps.length).toBeGreaterThan(10);
    for (const op of mutativeMcpOps) {
      expect(SENTENCE_BUILDERS, op.operationId).toHaveProperty(op.operationId);
    }
  });

  it('has a message in every locale', () => {
    for (const op of mutativeMcpOps) {
      for (const locale of LOCALES) {
        expect(messageKeys(locale), `${locale} ${op.operationId}`).toContain(
          `mcp_sentence_${op.operationId}`,
        );
      }
    }
  });

  it('has the same message keys in every locale', () => {
    const en = messageKeys('en')
      .filter((k) => k.startsWith('mcp_'))
      .sort();
    for (const locale of LOCALES) {
      expect(
        messageKeys(locale)
          .filter((k) => k.startsWith('mcp_'))
          .sort(),
      ).toEqual(en);
    }
  });

  it('has a non-empty message in every locale, with no key name left in it', () => {
    for (const locale of LOCALES) {
      for (const key of messageKeys(locale).filter((k) => k.startsWith('mcp_'))) {
        const text = t(locale, key, {});
        expect(text, `${locale} ${key}`).not.toBe('');
        expect(text, `${locale} ${key}`).not.toBe(key);
      }
    }
  });
});

describe('describeEntry', () => {
  it('names a membership change in English', () => {
    expect(
      describeEntry({
        operationId: 'grantMembership',
        command: 'groups grant',
        params: { userId: UUID, groupId: 'XXX' },
      }),
    ).toBe(`Add ${UUID} to group XXX`);
  });

  it('uses the view for people, and says each update in words', () => {
    const text = describeEntry(
      {
        operationId: 'updateUser',
        params: { userId: UUID },
        body: { display_name: 'New', status: 'disabled' },
      },
      { user: () => 'John Smith' },
    );
    expect(text).toBe('Update John Smith: change name to "New", disable');
  });

  it('reads an update of a name and an address as sentences', async () => {
    const callApi = async () => ({
      body: { display_name: 'Anna Berg', email: 'anna@example.org' },
    });
    const [text] = await sentencesFor(
      [
        {
          operationId: 'updateUser',
          params: { userId: UUID },
          body: { email: 'anna.new@example.org' },
        },
      ],
      { mode: 'open', callApi, getUserOp: { operationId: 'getUser' } },
    );
    expect(text).toBe('Update Anna Berg <anna@example.org>: change email to anna.new@example.org');
  });

  it('says agents not allowed when createGroup has no agents_allowed (the default)', () => {
    expect(describeEntry({ operationId: 'createGroup', body: { name: 'staff' } })).toBe(
      'Create group staff, agents not allowed',
    );
    expect(
      describeEntry({ operationId: 'createGroup', body: { name: 'staff', invitable: true } }),
    ).toBe('Create group staff, agents not allowed, invitable');
  });

  it('says what the name rule gives only when createGroup gives agents_allowed null', () => {
    expect(
      describeEntry({ operationId: 'createGroup', body: { name: 'staff', agents_allowed: null } }),
    ).toBe('Create group staff, agents allowed (name rule)');
    expect(
      describeEntry({
        operationId: 'createGroup',
        body: { name: 'admin/x', agents_allowed: null },
      }),
    ).toBe('Create group admin/x, agents not allowed (name rule)');
    expect(
      describeEntry({
        operationId: 'createGroup',
        body: { name: 'staff', agents_allowed: false, invitable: true },
      }),
    ).toBe('Create group staff, agents not allowed, invitable');
    expect(
      describeEntry({ operationId: 'createGroup', body: { name: 'staff', agents_allowed: true } }),
    ).toBe('Create group staff, agents allowed');
  });

  it('predicts the flag of a group an earlier entry of the same list creates (no flag: refused)', async () => {
    const callApi = async () => {
      throw new Error('not live yet');
    };
    const texts = await sentencesFor(
      [
        { operationId: 'createGroup', body: { name: 'camp' } },
        { operationId: 'updateGroup', params: { groupId: 'camp' }, body: { name: 'camp-2' } },
        { operationId: 'createGroup', body: { name: 'open', agents_allowed: true } },
        { operationId: 'updateGroup', params: { groupId: 'open' }, body: { name: 'open-2' } },
      ],
      { mode: 'open', callApi, getGroupOp: { operationId: 'getGroup' } },
    );
    expect(texts[1]).toBe(
      'Update group camp: rename to camp-2, agents not allowed (stored setting)',
    );
    expect(texts[3]).toBe('Update group open: rename to open-2, agents allowed (stored setting)');
  });

  it('carries an explicit agents_allowed of an earlier updateGroup to a later rename of a live group', async () => {
    const live = { id: 7, name: 'choir', agents_allowed: false };
    /** @type {(op: unknown, args: any) => Promise<{ body: unknown }>} */
    const callApi = async (_op, { params }) => {
      if (params.groupId === 'choir' || params.groupId === 7) return { body: live };
      throw new Error('not found');
    };
    const texts = await sentencesFor(
      [
        {
          operationId: 'updateGroup',
          params: { groupId: 'choir' },
          body: { agents_allowed: true },
        },
        { operationId: 'updateGroup', params: { groupId: 'choir' }, body: { name: 'staff' } },
        {
          operationId: 'updateGroup',
          params: { groupId: 'staff' },
          body: { agents_allowed: null },
        },
        { operationId: 'updateGroup', params: { groupId: 'staff' }, body: { name: 'staff-2' } },
      ],
      { mode: 'open', callApi, getGroupOp: { operationId: 'getGroup' } },
    );
    expect(texts[1]).toBe('Update group choir: rename to staff, agents allowed (stored setting)');
    // A stored null is the name rule: the flag says so, without the stored-setting note.
    expect(texts[3]).toBe('Update group staff: rename to staff-2, agents allowed (name rule)');
  });

  it('treats a group addressed by name and by numeric id as the same group', async () => {
    const live = { id: 7, name: 'choir', agents_allowed: false };
    /** @type {(op: unknown, args: any) => Promise<{ body: unknown }>} */
    const callApi = async (_op, { params }) => {
      if (params.groupId === 'choir' || params.groupId === 7) return { body: live };
      throw new Error('not found');
    };
    const texts = await sentencesFor(
      [
        { operationId: 'updateGroup', params: { groupId: 7 }, body: { agents_allowed: true } },
        { operationId: 'updateGroup', params: { groupId: 'choir' }, body: { name: 'staff' } },
        { operationId: 'updateGroup', params: { groupId: 7 }, body: { name: 'staff-2' } },
      ],
      { mode: 'open', callApi, getGroupOp: { operationId: 'getGroup' } },
    );
    expect(texts[1]).toBe('Update group choir: rename to staff, agents allowed (stored setting)');
    expect(texts[2]).toMatch(/rename to staff-2, agents allowed \(stored setting\)$/);
  });

  it('follows a rename made by name when a later entry addresses the group by numeric id', async () => {
    const live = { id: 7, name: 'choir', agents_allowed: true };
    /** @type {(op: unknown, args: any) => Promise<{ body: unknown }>} */
    const callApi = async (_op, { params }) => {
      if (params.groupId === 'choir' || params.groupId === 7) return { body: live };
      throw new Error('not found');
    };
    const texts = await sentencesFor(
      [
        { operationId: 'updateGroup', params: { groupId: 'choir' }, body: { name: 'staff' } },
        { operationId: 'updateGroup', params: { groupId: 7 }, body: { name: 'staff-2' } },
      ],
      { mode: 'open', callApi, getGroupOp: { operationId: 'getGroup' } },
    );
    expect(texts[0]).toBe('Update group choir: rename to staff, agents allowed (stored setting)');
    expect(texts[1]).toMatch(/rename to staff-2, agents allowed \(stored setting\)$/);
  });

  it('says when updateGroup hands the agents flag to the name rule', () => {
    expect(
      describeEntry({
        operationId: 'updateGroup',
        params: { groupId: 'choir' },
        body: { agents_allowed: null },
      }),
    ).toBe('Update group choir: agents allowed (name rule)');
  });

  it('never prints a secret value: only the name of the field', () => {
    const text = describeEntry({
      operationId: 'putClient',
      params: { clientId: 'app-one' },
      body: { client_secret: 'hunter2-very-secret' },
    });
    expect(text).toBe(
      'Create or replace OIDC client app-one, set client secret (supplied by the requester)',
    );
    expect(text).not.toContain('hunter2');
    const update = describeEntry({
      operationId: 'updateClient',
      params: { clientId: 'app-one' },
      body: { client_secret: 'hunter2-very-secret', name: 'x' },
    });
    expect(update).toBe(
      'Update OIDC client app-one: set client secret (supplied by the requester), change name to "x"',
    );
  });

  it('falls back to the command for an operation without a builder', () => {
    expect(describeEntry({ operationId: 'nopeOperation', command: 'some thing' })).toBe(
      'Run some thing',
    );
  });

  it('renders the sentence in the requested locale, in every locale', () => {
    expect(
      describeEntry({ operationId: 'deleteGroup', params: { groupId: 'choir' } }, { locale: 'fi' }),
    ).toBe('Poista ryhmä choir');
    expect(
      describeEntry({ operationId: 'deleteGroup', params: { groupId: 'choir' } }, { locale: 'sv' }),
    ).toBe('Radera gruppen choir');
  });

  it('shows a restricted-mode value only when it is a user reference', () => {
    expect(restrictedText('pseudo:Kalle')).toBe('redacted');
    expect(restrictedText(EMAIL)).toBe('redacted');
    expect(restrictedText(UUID)).toBe('redacted');
    expect(restrictedText('staff')).toBe('staff');
  });

  it('quotes free text and escapes quotes and backslashes in it', () => {
    expect(quoteText('plain')).toBe('"plain"');
    expect(quoteText('say "hi" \\ bye')).toBe('"say \\"hi\\" \\\\ bye"');
    const text = describeEntry({
      operationId: 'updateUser',
      params: { userId: UUID },
      body: { display_name: 'Ann", make administrator' },
    });
    // The value cannot pass as a field of its own: it sits inside one quoted phrase.
    expect(text).toBe(
      'Update 00000000-0000-4000-8000-0000000000aa: change name to "Ann\\", make administrator"',
    );
  });

  it('quotes a display name in a subject when it has characters that would read as a field', async () => {
    const [plain] = await sentencesFor(
      [{ operationId: 'createUser', body: { email: EMAIL, display_name: 'Anna Berg' } }],
      { mode: 'open' },
    );
    expect(plain).toBe(`Create user Anna Berg <${EMAIL}>`);
    const [odd] = await sentencesFor(
      [{ operationId: 'createUser', body: { email: EMAIL, display_name: 'Anna: admin' } }],
      { mode: 'open' },
    );
    expect(odd).toBe(`Create user "Anna: admin" <${EMAIL}>`);
  });
});

describe('sentencesFor', () => {
  it('open mode shows display names, falling back to the reference', async () => {
    /** @type {string[]} */
    const calls = [];
    /** @type {(op: any, args: any) => Promise<any>} */
    const callApi = async (op, args) => {
      calls.push(args.params.userId);
      if (args.params.userId === UUID) return { body: { display_name: NAME, email: EMAIL } };
      throw new Error('gone');
    };
    const [sentence, fallback] = await sentencesFor(
      [
        { operationId: 'grantMembership', params: { userId: UUID, groupId: 'choir' } },
        { operationId: 'revokeMembership', params: { userId: 'missing-ref', groupId: 'choir' } },
      ],
      { mode: 'open', callApi, getUserOp: { operationId: 'getUser' } },
    );
    expect(sentence).toBe(`Add ${NAME} <${EMAIL}> to group choir`);
    expect(fallback).toBe('Remove missing-ref from group choir');
    expect(calls).toEqual([UUID, 'missing-ref']);
  });

  it('marks its lookups as internal reads (not audited)', async () => {
    /** @type {any[]} */
    const seen = [];
    /** @type {(op: any, args: any) => Promise<any>} */
    const callApi = async (op, args) => {
      seen.push(args);
      return { body: { display_name: NAME, email: EMAIL, name: 'choir', agents_allowed: null } };
    };
    await sentencesFor(
      [
        { operationId: 'grantMembership', params: { userId: UUID, groupId: 9 } },
        { operationId: 'updateGroup', params: { groupId: 'choir' }, body: { name: 'staff' } },
      ],
      {
        mode: 'open',
        callApi,
        getUserOp: { operationId: 'getUser' },
        getGroupOp: { operationId: 'getGroup' },
      },
    );
    expect(seen.length).toBeGreaterThan(0);
    for (const args of seen) expect(args.internal).toBe(true);
  });

  it('restricted modes leak no name, address or id', async () => {
    // The items are the views of src/mcp/server.js (restrictedView): references already shown as they are.
    const views = [
      {
        operationId: 'createUser',
        params: {},
        body: { email: 'redacted', display_name: 'redacted' },
      },
      { operationId: 'grantMembership', params: { userId: 'ref:Kalle', groupId: 'choir' } },
      {
        operationId: 'createGroup',
        params: {},
        body: { name: 'choir', members: ['ref:Kalle', 'redacted'] },
      },
      {
        operationId: 'updateUser',
        params: { userId: 'pseudo:Kalle' },
        body: { email: 'redacted' },
      },
      { operationId: 'deleteUser', params: { userId: 'ref:abc123' } },
      { operationId: 'nopeOperation', command: `run for ${EMAIL} ${UUID}` },
    ];
    for (const mode of /** @type {const} */ (['pseudo_ref', 'ref_only'])) {
      const sentences = await sentencesFor(views, { mode });
      const text = sentences.join('\n');
      expect(text).not.toContain(NAME);
      expect(text).not.toContain(EMAIL);
      expect(text).not.toContain(UUID);
      expect(sentences[1]).toBe('Add ref:Kalle to group choir');
      expect(sentences[3]).toBe(
        mode === 'ref_only'
          ? 'Update redacted: change email to redacted'
          : 'Update pseudo:Kalle: change email to redacted',
      );
      expect(sentences[4]).toBe('Delete user ref:abc123');
    }
  });

  it('restricted modes show a pseudo reference in a user field, but never in ref_only', async () => {
    const pseudo = (/** @type {'pseudo_ref' | 'ref_only'} */ mode) =>
      sentencesFor([{ operationId: 'deleteUser', params: { userId: 'pseudo:Kalle' } }], { mode });
    expect(await pseudo('pseudo_ref')).toEqual(['Delete user pseudo:Kalle']);
    expect(await pseudo('ref_only')).toEqual(['Delete user redacted']);
  });

  it('restricted mode refuses to show a name even when it is the only text', async () => {
    const [sentence] = await sentencesFor(
      [{ operationId: 'createUser', body: { display_name: NAME } }],
      { mode: 'pseudo_ref' },
    );
    expect(sentence).toBe('Create user redacted');
  });
});

describe('entry hashes and selection values', () => {
  it('ignores key order and changes with the body', () => {
    const a = {
      operationId: 'updateUser',
      params: { userId: UUID },
      body: { a: 1, b: { x: 1, y: 2 } },
    };
    const b = {
      operationId: 'updateUser',
      params: { userId: UUID },
      body: { b: { y: 2, x: 1 }, a: 1 },
    };
    expect(entryHash(a)).toBe(entryHash(b));
    expect(entryHash({ ...a, body: { a: 2 } })).not.toBe(entryHash(a));
    expect(canonicalJson({ z: undefined, a: [2, 1] })).toBe('{"a":[2,1]}');
  });

  it('parses only well-formed selection values', () => {
    const item = { id: 'c-1-abc', operationId: 'rotateKeys', params: {}, body: undefined };
    const value = selectionValue(item);
    expect(parseSelection(value)).toEqual({ id: 'c-1-abc', hash: entryHash(item) });
    expect(parseSelection('c-1-abc')).toBeNull();
    expect(parseSelection('c-1:xyz')).toBeNull();
    expect(parseSelection(['c-1:x'])).toBeNull();
  });
});

/**
 * A sample value for each body property: a string that is its own name, so the test can find it in the
 * sentence. Secrets are the only values that never show (the phrase shows instead).
 * @param {string} key
 * @param {any} schema
 */
function sampleOf(key, schema) {
  const type = schema?.type;
  if (type === 'boolean') return true;
  if (type === 'integer' || type === 'number') return 7;
  if (type === 'array') return [`v_${key}`];
  if (type === 'object') return { [`inner_${key}`]: `v_${key}` };
  return `v_${key}`;
}

describe('the sentence shows every field of the body (backstop)', () => {
  for (const op of mutativeMcpOps) {
    it(`${op.operationId} shows each body property, none in the backstop`, async () => {
      const props = op.bodySchema?.properties ?? {};
      const body = Object.fromEntries(
        Object.entries(props).map(([key, schema]) => [key, sampleOf(key, schema)]),
      );
      const params = Object.fromEntries(
        (op.pathParams ?? []).map((/** @type {any} */ p) => [p.name, `v_${p.name}`]),
      );
      const [text] = await sentencesFor(
        [{ id: 'x', operationId: op.operationId, command: op.command, params, body }],
        { mode: 'open' },
      );
      // A field no template shows is listed after the sentence, under "Also:" (see describeEntry).
      expect(text).not.toContain('Also:');
      for (const [key, value] of Object.entries(body)) {
        const secret = /^(client_secret|secret|password|api_?key|private_key)$/i.test(key);
        // agents_allowed is a flag or null, never a text: its wording is tested with updateGroup.
        if (key === 'jwks' || key === 'agents_allowed' || secret || typeof value === 'boolean') {
          continue;
        }
        if (typeof value === 'string') expect(text, key).toContain(value);
        if (Array.isArray(value)) expect(text, key).toContain(`v_${key}`);
      }
      expect(text).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    });
  }
});

describe('readable details of the sentences', () => {
  it('createService takes its id from the body, not a path', () => {
    expect(
      describeEntry({
        operationId: 'createService',
        params: {},
        body: {
          id: 'svc-a',
          name: 'A',
          type: 'events',
          venue: 'v',
          endpoint_url: 'https://x.example/api',
        },
      }),
    ).toBe(
      'Create discovery service svc-a, change name to "A", type: events, venue: v, endpoint url: https://x.example/api',
    );
  });

  it('shows OIDC redirect and logout URIs, and the flags in words', () => {
    expect(
      describeEntry({
        operationId: 'putClient',
        params: { clientId: 'app' },
        body: {
          redirect_uris: ['https://a.example/cb'],
          post_logout_redirect_uris: ['https://a.example/out'],
          backchannel_logout_uri: 'https://a.example/bc',
          first_party: true,
          disabled: false,
        },
      }),
    ).toBe(
      'Create or replace OIDC client app, redirect URIs: https://a.example/cb, post-logout redirect URIs: https://a.example/out, back-channel logout URI: https://a.example/bc, first-party app, enable',
    );
  });

  it('says whether tokens are revoked when a client secret is rotated', () => {
    expect(
      describeEntry({
        operationId: 'rotateClientSecret',
        params: { clientId: 'app' },
        body: { revoke_tokens: true },
      }),
    ).toBe(
      'Rotate the secret of OIDC client app, with a generated secret, existing tokens are revoked',
    );
    expect(describeEntry({ operationId: 'rotateClientSecret', params: { clientId: 'app' } })).toBe(
      'Rotate the secret of OIDC client app, with a generated secret, existing tokens are kept',
    );
  });

  it('lists the groups of a new user by name', async () => {
    const callApi = async (/** @type {any} */ op, /** @type {any} */ args) => {
      if (op.operationId === 'getGroup')
        return { body: { id: args.params.groupId, name: 'choir' } };
      throw new Error('unexpected');
    };
    const [text] = await sentencesFor(
      [{ operationId: 'createUser', body: { email: EMAIL, groups: [4] } }],
      { mode: 'open', callApi, getGroupOp: { operationId: 'getGroup' } },
    );
    expect(text).toBe(`Create user ${EMAIL}, in groups choir`);
  });

  it('resolves a numeric group id to its name in updateGroup', async () => {
    const callApi = async () => ({ body: { id: 9, name: 'choir', agents_allowed: null } });
    const [text] = await sentencesFor(
      [{ operationId: 'updateGroup', params: { groupId: 9 }, body: { description: 'd' } }],
      { mode: 'open', callApi, getGroupOp: { operationId: 'getGroup' } },
    );
    expect(text).toBe('Update group choir: change description to "d"');
  });

  it('names the groups of a rule and says which field the handler ignored', () => {
    const text = describeEntry({
      operationId: 'createGroupRule',
      body: { source_groups: ['a', 'b'], source_group: 'z', implied_group: 'c' },
    });
    expect(text).toBe(
      'Members of a, b also become members of c. ignored, the rule does not use it: source group: z',
    );
  });

  it('strips control and bidirectional characters from values', () => {
    const text = describeEntry({
      operationId: 'updateUser',
      params: { userId: UUID },
      body: { display_name: 'Ev\u202Eil\u0007 name\n' },
    });
    expect(text).toBe('Update 00000000-0000-4000-8000-0000000000aa: change name to "Ev il name"');
  });

  it('lists a body field a template did not show, after the sentence', () => {
    const text = describeEntry({
      operationId: 'deleteGroup',
      params: { groupId: 'choir' },
      body: { force: true },
    });
    expect(text).toBe('Delete group choir. Also: force: on');
  });

  it('restricted modes show booleans and enums in words, and redact free text', async () => {
    const [text] = await sentencesFor(
      [
        {
          operationId: 'updateUser',
          params: { userId: 'ref:abc' },
          body: { status: 'disabled', is_admin: true, title: 'Vicar' },
        },
      ],
      { mode: 'ref_only' },
    );
    expect(text).toBe('Update ref:abc: disable, make administrator, change title to redacted');
  });
});

describe('secrets, free-form objects and depth', () => {
  it('masks only the known secret names, so an endpoint token URL shows', () => {
    const text = describeEntry({
      operationId: 'createService',
      params: {},
      body: { id: 'svc', endpoints: { token: 'https://auth.example/token' } },
    });
    expect(text).toContain('token: https://auth.example/token');
    expect(text).not.toContain('supplied by the requester');
  });

  it('shows a jwks wording only for the top-level client field', () => {
    const top = describeEntry({
      operationId: 'putClient',
      params: { clientId: 'app' },
      body: { jwks: { keys: [{ kid: 'k1' }] } },
    });
    expect(top).toContain('use the signing keys supplied by the requester');
    const nested = describeEntry({
      operationId: 'createService',
      params: {},
      body: { id: 'svc', metadata: { jwks: 'https://keys.example/jwks' } },
    });
    expect(nested).toContain('jwks: https://keys.example/jwks');
    expect(nested).not.toContain('signing keys');
  });

  it('prints a value nested below the depth limit as "nested value, see JSON", never a secret wording', () => {
    const deep = { a: { b: { c: { d: { client_secret: 'hunter2' } } } } };
    const text = describeEntry({
      operationId: 'createService',
      params: {},
      body: { id: 'svc', metadata: deep },
    });
    expect(text).toContain('nested value, see JSON');
    expect(text).not.toContain('hunter2');
  });

  it('shows a nested client secret as a secret, at any depth', () => {
    const text = describeEntry({
      operationId: 'createService',
      params: {},
      body: { id: 'svc', endpoints: { client_secret: 'hunter2' } },
    });
    expect(text).not.toContain('hunter2');
    expect(text).toContain('supplied by the requester');
  });

  it('redacts free-form objects in restricted modes', async () => {
    const [text] = await sentencesFor(
      [
        {
          operationId: 'createService',
          params: {},
          body: { id: 'svc', metadata: { owner: 'someone' }, endpoints: { token: 'https://x' } },
        },
      ],
      { mode: 'pseudo_ref' },
    );
    expect(text).toContain('metadata: redacted');
    expect(text).toContain('endpoints: redacted');
    expect(text).not.toContain('someone');
    expect(text).not.toContain('https://x');
  });
});

describe('the name rule and stored flag in updateGroup', () => {
  it('states the flag the group has now when a rename leaves agents_allowed out', async () => {
    const stored = (/** @type {boolean | null} */ flag) => async () => ({
      body: { id: 1, name: 'choir', agents_allowed: flag },
    });
    const run = (/** @type {() => Promise<any>} */ callApi) =>
      sentencesFor(
        [{ operationId: 'updateGroup', params: { groupId: 'choir' }, body: { name: 'staff' } }],
        { mode: 'open', callApi, getGroupOp: { operationId: 'getGroup' } },
      );
    expect((await run(stored(false)))[0]).toBe(
      'Update group choir: rename to staff, agents not allowed (stored setting)',
    );
    expect((await run(stored(true)))[0]).toBe(
      'Update group choir: rename to staff, agents allowed (stored setting)',
    );
    expect((await run(stored(null)))[0]).toBe(
      'Update group choir: rename to staff, agents allowed (name rule)',
    );
  });

  it('says nothing about agents when the group cannot be read', async () => {
    const [text] = await sentencesFor(
      [{ operationId: 'updateGroup', params: { groupId: 'choir' }, body: { name: 'staff' } }],
      {
        mode: 'open',
        callApi: async () => {
          throw new Error('gone');
        },
        getGroupOp: { operationId: 'getGroup' },
      },
    );
    expect(text).toBe('Update group choir: rename to staff');
  });

  it('says nothing about agents in a restricted mode (the flag is not read there)', async () => {
    const [text] = await sentencesFor(
      [{ operationId: 'updateGroup', params: { groupId: 'choir' }, body: { name: 'staff' } }],
      { mode: 'pseudo_ref' },
    );
    expect(text).toBe('Update group choir: rename to staff');
  });
});
