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
    expect(text).toBe('Update John Smith: display_name, status disabled');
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
    expect(refused).toBe('Create group staff, agents not allowed, invitable');
    const allowed = describeEntry({
      operationId: 'createGroup',
      body: { name: 'staff', agents_allowed: true },
    });
    expect(allowed).toBe('Create group staff, agents allowed');
  });

  it('says when updateGroup changes the agents flag', () => {
    const text = describeEntry({
      operationId: 'updateGroup',
      params: { groupId: 'choir' },
      body: { agents_allowed: null },
    });
    expect(text).toMatch(/^Update group choir: agents decided by the name rule/);
  });

  it('never prints a secret value: only the names of the fields', () => {
    const text = describeEntry({
      operationId: 'putClient',
      params: { clientId: 'app-one' },
      body: { client_secret: 'hunter2-very-secret' },
    });
    expect(text).toBe('Create or replace OIDC client app-one');
    expect(text).not.toContain('hunter2');
    const update = describeEntry({
      operationId: 'updateClient',
      params: { clientId: 'app-one' },
      body: { client_secret: 'hunter2-very-secret', name: 'x' },
    });
    expect(update).toBe('Update OIDC client app-one: client_secret, name');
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
    expect(sentence).toBe(`Add ${NAME} to group choir`);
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
      expect(sentences[3]).toBe('Update pseudo:Kalle: email');
      expect(sentences[4]).toBe('Delete user ref:abc123');
    }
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
