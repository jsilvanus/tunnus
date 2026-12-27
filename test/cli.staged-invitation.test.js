import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';

// `tunnus mcp commit` with a staged invitation on the list: it stays there (it runs only on the
// changes page), and the entries after it still run.

const invitation = {
  id: 'inv-entry',
  operationId: 'createInvitation',
  command: 'invitations create',
  summary: 'Create an invitation',
  method: 'post',
  path: '/invitations',
  params: {},
  body: { purpose: 'Rota helpers', groupIds: [1], maxUses: 1, days: 7 },
  stagedAt: '2026-12-27T00:00:00.000Z',
  stagedBy: null,
};

const after = {
  id: 'after-entry',
  operationId: 'getUser',
  command: 'users show',
  summary: 'Get a user',
  method: 'get',
  path: '/users/{userId}',
  params: { userId: 'self' },
  body: undefined,
  stagedAt: '2026-12-27T00:00:01.000Z',
  stagedBy: null,
};

describe('tunnus mcp commit and a staged invitation', () => {
  it('leaves the invitation on the list and runs the entry after it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tunnus-cli-inv-'));
    const statePath = join(dir, 'mcp.json');
    writeFileSync(
      statePath,
      JSON.stringify(
        { mode: 'commit-list', listLocked: true, commitList: [invitation, after] },
        null,
        2,
      ),
    );
    /** @type {string[]} */
    const paths = [];
    /** @type {string[]} */
    const out = [];
    const code = await main(['mcp', 'commit', '--yes'], {
      env: {
        TUNNUS_URL: 'https://id.example.org',
        TUNNUS_ADMIN_TOKEN: 'tun_x',
        TUNNUS_MCP_STATE: statePath,
      },
      stdout: { write: (/** @type {string} */ s) => out.push(s) },
      stderr: { write: () => {} },
      isTTY: false,
      fetch: async (/** @type {any} */ url) => {
        paths.push(new URL(String(url)).pathname);
        return new Response(JSON.stringify({ id: 'self' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(code).toBe(0);
    // The invitation is never sent to the admin API; the entry after it is.
    expect(paths.some((p) => p.startsWith('/admin/api/v1/invitations'))).toBe(false);
    expect(paths.length).toBe(1);
    const left = JSON.parse(readFileSync(statePath, 'utf8')).commitList;
    expect(left.map((/** @type {any} */ i) => i.id)).toEqual(['inv-entry']);
    expect(out.join('')).toContain('stay on the list');
  });
});
