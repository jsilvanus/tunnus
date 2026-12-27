import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { clientOperations } from '../src/client/operations.js';
import { main } from '../src/cli/main.js';
import { formatObject, formatTable } from '../src/cli/format.js';

// The CLI in a restricted identity mode: answers without a token, e-mail address or date; the
// session header; the commit list without the identity record.

const spec = loadSpec();
const opsById = new Map(clientOperations(spec).map((o) => [o.operationId, o]));

/** @param {string} id */
const itemSchemaOf = (id) =>
  /** @type {any} */ (opsById.get(id)).responseSchema?.properties?.items?.items;

describe('restricted answers in the CLI', () => {
  it('whoami: the self answer has no token and no undefined text', () => {
    const text = formatObject({
      user: {
        id: 'self',
        is_self: true,
        account_type: 'person',
        status: 'active',
        is_admin: true,
        groups: ['admin'],
      },
      identity_mode: 'pseudo_ref',
    });
    expect(text).toContain('user.id: self');
    expect(text).toContain('identity_mode: pseudo_ref');
    expect(text).not.toContain('undefined');
    expect(text).not.toContain('token');
    expect(text).not.toMatch(/@/);
  });

  it('pseudonyms list: a readable table with the exact values', () => {
    const text = formatTable(
      [
        {
          label: 'Operator 1',
          value: 'pseudo:Operator 1',
          spoken_forms: ['the first', 'operator one'],
        },
        { label: 'Operator 2', value: 'pseudo:Operator 2', spoken_forms: [] },
      ],
      itemSchemaOf('listPseudonyms'),
    );
    const lines = text.trimEnd().split('\n');
    expect(lines[0]).toMatch(/label\s+value\s+spoken_forms/);
    expect(lines[1]).toContain('pseudo:Operator 1');
    expect(lines[1]).toContain('the first,operator one');
    expect(text).not.toContain('undefined');
  });

  it('a listing of people shows the references and no dates or addresses', () => {
    const text = formatTable(
      [
        {
          id: 'ref:abc',
          account_type: 'person',
          status: 'active',
          is_admin: false,
          has_signed_in: true,
        },
        {
          id: 'self',
          is_self: true,
          account_type: 'person',
          status: 'active',
          is_admin: true,
          has_signed_in: true,
        },
      ],
      itemSchemaOf('listUsers'),
    );
    expect(text).toContain('ref:abc');
    expect(text).not.toContain('undefined');
    expect(text).not.toMatch(/@/);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});

describe('the session header and the commit list', () => {
  /** @returns {{ dir: string, statePath: string }} */
  function stateFile(/** @type {any[]} */ commitList) {
    const dir = mkdtempSync(join(tmpdir(), 'tunnus-cli-'));
    const statePath = join(dir, 'mcp.json');
    writeFileSync(
      statePath,
      JSON.stringify({ mode: 'commit-list', listLocked: true, commitList }, null, 2),
    );
    return { dir, statePath };
  }

  const entry = {
    id: 'entry-1',
    operationId: 'getUser',
    command: 'users show',
    summary: 'Get a user',
    method: 'get',
    path: '/users/{userId}',
    params: { userId: 'self' },
    body: undefined,
    stagedAt: '2026-12-27T00:00:00.000Z',
    stagedBy: null,
    identity: {
      session: 'hash',
      sessionKey: 'SECRET-SESSION-KEY',
      params: { userId: 'self' },
      body: undefined,
      labels: {},
    },
  };

  it('list --json never prints the identity record or the session key', async () => {
    const { statePath } = stateFile([entry]);
    /** @type {string[]} */
    const out = [];
    const code = await main(['mcp', 'list', '--json'], {
      env: {
        TUNNUS_URL: 'https://id.example.org',
        TUNNUS_ADMIN_TOKEN: 'tun_x',
        TUNNUS_MCP_STATE: statePath,
      },
      stdout: { write: (/** @type {string} */ t) => out.push(t) },
      stderr: { write: () => {} },
      isTTY: false,
      fetch: async () => new Response('{}', { status: 200 }),
    });
    expect(code).toBe(0);
    const text = out.join('');
    expect(text).toContain('entry-1');
    expect(text).not.toContain('SECRET-SESSION-KEY');
    expect(text).not.toContain('identity');
  });

  it('commit sends the entry session of a restricted entry, and no header otherwise', async () => {
    const { statePath } = stateFile([entry, { ...entry, id: 'entry-2', identity: undefined }]);
    /** @type {(string | null)[]} */
    const seen = [];
    const code = await main(['mcp', 'commit', '--yes'], {
      env: {
        TUNNUS_URL: 'https://id.example.org',
        TUNNUS_ADMIN_TOKEN: 'tun_x',
        TUNNUS_MCP_STATE: statePath,
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      isTTY: false,
      fetch: async (/** @type {any} */ _url, /** @type {any} */ init) => {
        seen.push(new Headers(init?.headers).get('tunnus-identity-session'));
        return new Response(JSON.stringify({ id: 'self' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(code).toBe(0);
    expect(seen).toEqual(['SECRET-SESSION-KEY', null]);
    expect(readFileSync(statePath, 'utf8')).not.toContain('entry-1');
  });

  it('TUNNUS_IDENTITY_SESSION is sent by a CLI call when set, and nothing is sent without it', async () => {
    /** @type {(string | null)[]} */
    const seen = [];
    const fetchFn = async (/** @type {any} */ _url, /** @type {any} */ init) => {
      seen.push(new Headers(init?.headers).get('tunnus-identity-session'));
      return new Response(JSON.stringify({ identity_mode: 'ref_only', user: { id: 'self' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const base = { TUNNUS_URL: 'https://id.example.org', TUNNUS_ADMIN_TOKEN: 'tun_x' };
    const io = (/** @type {Record<string, string>} */ env) => ({
      env: { ...base, ...env },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      isTTY: false,
      fetch: fetchFn,
    });
    await main(['whoami'], io({ TUNNUS_IDENTITY_SESSION: 'my-session' }));
    await main(['whoami'], io({}));
    expect(seen).toEqual(['my-session', null]);
  });

  it('commit sends TUNNUS_IDENTITY_SESSION for an entry without an identity record, but no MCP header', async () => {
    const { statePath } = stateFile([{ ...entry, id: 'entry-3', identity: undefined }]);
    /** @type {{ mcp: string | null, session: string | null }[]} */
    const seen = [];
    const code = await main(['mcp', 'commit', '--yes'], {
      env: {
        TUNNUS_URL: 'https://id.example.org',
        TUNNUS_ADMIN_TOKEN: 'tun_x',
        TUNNUS_MCP_STATE: statePath,
        TUNNUS_IDENTITY_SESSION: 'ENV-SESSION',
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      isTTY: false,
      fetch: async (/** @type {any} */ _url, /** @type {any} */ init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          mcp: headers.get('tunnus-client'),
          session: headers.get('tunnus-identity-session'),
        });
        return new Response(JSON.stringify({ id: 'self' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(code).toBe(0);
    expect(seen).toEqual([{ mcp: null, session: 'ENV-SESSION' }]);
  });
});
