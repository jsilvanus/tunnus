import { describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { clientOperations } from '../src/client/operations.js';
import { LOCALES, messageKeys } from '../src/i18n.js';
import { canonicalJson, entryHash, parseSelection, selectionValue } from '../src/mcp/entries.js';
import {
  describeEntry,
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

  it('uses the view for people and says which fields an update changes', () => {
    const text = describeEntry(
      {
        operationId: 'updateUser',
        params: { userId: UUID },
        body: { display_name: 'New', status: 'disabled' },
      },
      { user: () => 'John Smith' },
    );
    expect(text).toBe('Update John Smith: display_name = New, status = disabled');
  });

  it('says what the name rule gives when createGroup has no agents_allowed', () => {
    const rule = describeEntry({ operationId: 'createGroup', body: { name: 'staff' } });
    expect(rule).toContain('agents decided by the name rule (agents would be allowed');
    const privileged = describeEntry({ operationId: 'createGroup', body: { name: 'admin/x' } });
    expect(privileged).toContain('agents would not be allowed');
    const refused = describeEntry({
      operationId: 'createGroup',
      body: { name: 'staff', agents_allowed: false, invitable: true },
    });
    expect(refused).toBe(
      'Create group staff: name = staff, agents_allowed = false, invitable = true',
    );
    const allowed = describeEntry({
      operationId: 'createGroup',
      body: { name: 'staff', agents_allowed: true },
    });
    expect(allowed).toBe('Create group staff: name = staff, agents_allowed = true');
  });

  it('says when updateGroup changes the agents flag', () => {
    const text = describeEntry({
      operationId: 'updateGroup',
      params: { groupId: 'choir' },
      body: { agents_allowed: null },
    });
    expect(text).toBe(
      'Update group choir: agents_allowed = decided by the name rule, agents decided by the name rule (agents would be allowed for this name)',
    );
  });

  it('never prints a secret value: only the names of the fields', () => {
    const text = describeEntry({
      operationId: 'putClient',
      params: { clientId: 'app-one' },
      body: { client_secret: 'hunter2-very-secret' },
    });
    expect(text).toBe(
      'Create or replace OIDC client app-one: client_secret = with a secret supplied by the requester',
    );
    expect(text).not.toContain('hunter2');
    const update = describeEntry({
      operationId: 'updateClient',
      params: { clientId: 'app-one' },
      body: { client_secret: 'hunter2-very-secret', name: 'x' },
    });
    expect(update).toBe(
      'Update OIDC client app-one: client_secret = with a secret supplied by the requester, name = x',
    );
  });

  it('falls back to the command for an operation without a builder', () => {
    expect(describeEntry({ operationId: 'nopeOperation', command: 'some thing' })).toBe(
      'Run some thing',
    );
  });

  it('renders the sentence in the requested locale', () => {
    expect(
      describeEntry({ operationId: 'deleteGroup', params: { groupId: 'choir' } }, { locale: 'fi' }),
    ).toBe('Poista ryhmä choir');
  });

  it('shows a restricted-mode value only when it is a pseudo or ref reference', () => {
    expect(restrictedText('pseudo:Kalle')).toBe('pseudo:Kalle');
    expect(restrictedText(EMAIL)).toBe('redacted');
    expect(restrictedText(UUID)).toBe('redacted');
    expect(restrictedText('staff')).toBe('staff');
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

  it('restricted modes leak no name, address or id', async () => {
    const items = [
      {
        operationId: 'createUser',
        params: {},
        body: { email: EMAIL, display_name: NAME },
      },
      { operationId: 'grantMembership', params: { userId: UUID, groupId: 'choir' } },
      {
        operationId: 'createGroup',
        params: {},
        body: { name: 'choir', members: [UUID, EMAIL] },
      },
      { operationId: 'updateUser', params: { userId: 'pseudo:Kalle' }, body: { email: EMAIL } },
      { operationId: 'deleteUser', params: { userId: 'ref:abc123' } },
      { operationId: 'nopeOperation', command: `run for ${EMAIL} ${UUID}` },
    ];
    for (const mode of /** @type {const} */ (['pseudo_ref', 'ref_only'])) {
      const sentences = await sentencesFor(items, {
        mode,
        representUser: async (value) => (value === UUID ? 'pseudo:Kalle' : 'redacted'),
      });
      const text = sentences.join('\n');
      expect(text).not.toContain(NAME);
      expect(text).not.toContain(EMAIL);
      expect(text).not.toContain(UUID);
      expect(sentences[1]).toBe('Add pseudo:Kalle to group choir');
      expect(sentences[3]).toBe('Update pseudo:Kalle: email = redacted');
      expect(sentences[4]).toBe('Delete user ref:abc123');
    }
  });

  it('restricted mode refuses to show a name even when it is the only text', async () => {
    const [sentence] = await sentencesFor(
      [{ operationId: 'createUser', body: { display_name: NAME } }],
      { mode: 'pseudo_ref' },
    );
    expect(sentence).toBe('Create user redacted: display_name = redacted');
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
    it(`${op.operationId} shows the value of each body property`, async () => {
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
      for (const [key, value] of Object.entries(body)) {
        const secret = /(secret|password|private|api_?key)/i.test(key) && typeof value === 'string';
        if (key === 'jwks') {
          expect(text, key).toContain('with a key set supplied by the requester');
        } else if (secret) {
          expect(text, key).toContain('with a secret supplied by the requester');
          expect(text, key).not.toContain(`v_${key}`);
        } else if (Array.isArray(value)) {
          expect(text, key).toContain(`v_${key}`);
        } else if (typeof value === 'object') {
          expect(text, key).toContain(`v_${key}`);
        } else {
          expect(text, key).toContain(String(value));
        }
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
      'Create discovery service svc-a: id = svc-a, name = A, type = events, venue = v, endpoint_url = https://x.example/api',
    );
  });

  it('shows OIDC redirect and logout URIs and the boolean flags', () => {
    const text = describeEntry({
      operationId: 'putClient',
      params: { clientId: 'app' },
      body: {
        redirect_uris: ['https://a.example/cb'],
        post_logout_redirect_uris: ['https://a.example/out'],
        backchannel_logout_uri: 'https://a.example/bc',
        first_party: true,
        disabled: false,
      },
    });
    expect(text).toContain('redirect_uris = https://a.example/cb');
    expect(text).toContain('post_logout_redirect_uris = https://a.example/out');
    expect(text).toContain('backchannel_logout_uri = https://a.example/bc');
    expect(text).toContain('first_party = true');
    expect(text).toContain('disabled = false');
  });

  it('says whether tokens are revoked when a client secret is rotated', () => {
    expect(
      describeEntry({
        operationId: 'rotateClientSecret',
        params: { clientId: 'app' },
        body: { revoke_tokens: true },
      }),
    ).toBe(
      'Rotate the secret of OIDC client app: revoke_tokens = true, with a generated secret, existing tokens are revoked',
    );
    expect(describeEntry({ operationId: 'rotateClientSecret', params: { clientId: 'app' } })).toBe(
      'Rotate the secret of OIDC client app: with a generated secret, existing tokens are kept',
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
    expect(text).toContain('groups = choir');
    expect(text).toContain(`email = ${EMAIL}`);
  });

  it('resolves a numeric group id to its name in updateGroup, including the name-rule statement', async () => {
    const callApi = async () => ({ body: { id: 9, name: 'choir' } });
    const [text] = await sentencesFor(
      [{ operationId: 'updateGroup', params: { groupId: 9 }, body: { description: 'd' } }],
      { mode: 'open', callApi, getGroupOp: { operationId: 'getGroup' } },
    );
    expect(text).toBe('Update group choir: description = d');
    const [renamed] = await sentencesFor(
      [{ operationId: 'updateGroup', params: { groupId: 9 }, body: { name: 'staff' } }],
      { mode: 'open', callApi, getGroupOp: { operationId: 'getGroup' } },
    );
    expect(renamed).toContain(
      'agents decided by the name rule (agents would be allowed for this name)',
    );
  });

  it('names the groups of a rule and says which field the handler ignored', () => {
    const text = describeEntry({
      operationId: 'createGroupRule',
      body: { source_groups: ['a', 'b'], source_group: 'z', implied_group: 'c' },
    });
    expect(text).toBe(
      'Members of a, b also become members of c. ignored, the rule does not use it: source_group = z',
    );
  });

  it('strips control and bidirectional characters from values', () => {
    const text = describeEntry({
      operationId: 'updateUser',
      params: { userId: UUID },
      body: { display_name: 'Ev\u202Eil\u0007 name\n' },
    });
    expect(text).toBe('Update 00000000-0000-4000-8000-0000000000aa: display_name = Ev il name');
  });

  it('lists a body field a template did not show, after the sentence', () => {
    const text = describeEntry({
      operationId: 'deleteGroup',
      params: { groupId: 'choir' },
      body: { force: true },
    });
    expect(text).toBe('Delete group choir. Also: force = true');
  });

  it('restricted modes show booleans and enums, and redact free text', async () => {
    const [text] = await sentencesFor(
      [
        {
          operationId: 'updateUser',
          params: { userId: UUID },
          body: { status: 'disabled', is_admin: true, title: 'Vicar' },
        },
      ],
      { mode: 'ref_only', representUser: async () => 'ref:abc' },
    );
    expect(text).toBe('Update ref:abc: status = disabled, is_admin = true, title = redacted');
  });
});

describe('the name rule in updateGroup uses the resolved name of a numeric id', () => {
  it('says what the rule gives for the group the id names', async () => {
    const callApi = async () => ({ body: { id: 9, name: 'staff' } });
    const [text] = await sentencesFor(
      [{ operationId: 'updateGroup', params: { groupId: 9 }, body: { agents_allowed: null } }],
      { mode: 'open', callApi, getGroupOp: { operationId: 'getGroup' } },
    );
    expect(text).toBe(
      'Update group staff: agents_allowed = decided by the name rule, agents decided by the name rule (agents would be allowed for this name)',
    );
  });
});
