import { describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import { defaultMcpIdentityMode } from '../src/mcp/identity.js';
import { REAL_NAMES_WARNING } from '../src/mcp/realNamesWarning.js';

// The default identity mode in one helper (docs/mcp-unlinkable-identities.md, "Default mode").

describe('defaultMcpIdentityMode', () => {
  it('restricts an OAuth client, with or without MCP use', () => {
    expect(defaultMcpIdentityMode('oauth')).toBe('ref_only');
    expect(defaultMcpIdentityMode('oauth', { mcp: true })).toBe('ref_only');
  });

  it('restricts an admin token only when an MCP client uses it', () => {
    expect(defaultMcpIdentityMode('admin_token')).toBe('open');
    expect(defaultMcpIdentityMode('admin_token', {})).toBe('open');
    expect(defaultMcpIdentityMode('admin_token', { mcp: true })).toBe('ref_only');
  });
});

describe('the real-names warning', () => {
  it('says who sees the names and that only a local AI should', () => {
    expect(REAL_NAMES_WARNING).toContain('real names and e-mail addresses');
    expect(REAL_NAMES_WARNING).toContain('an AI that runs locally, on your own equipment');
  });
});

describe('tokens create and the warning on stderr', () => {
  /** @param {string[]} extra */
  async function createToken(extra) {
    /** @type {string[]} */
    const err = [];
    const code = await main(['tokens', 'create', '--label', 'test', ...extra], {
      env: { TUNNUS_URL: 'https://id.example.org', TUNNUS_ADMIN_TOKEN: 'tun_x' },
      stdout: { write: () => {} },
      stderr: { write: (/** @type {string} */ s) => err.push(s) },
      isTTY: false,
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: '00000000-0000-4000-8000-000000000001',
            user_id: '00000000-0000-4000-8000-000000000002',
            label: 'test',
            identity_mode: 'open',
            token: 'tun_' + 'a'.repeat(43),
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        ),
    });
    return { code, stderr: err.join('') };
  }

  it('warns when the mode is given as open', async () => {
    const { code, stderr } = await createToken(['--identity-mode', 'open']);
    expect(code).toBe(0);
    expect(stderr).toContain(`warning: ${REAL_NAMES_WARNING}`);
  });

  it('does not warn for a restricted mode, or when no mode is given', async () => {
    const restricted = await createToken(['--identity-mode', 'ref_only']);
    expect(restricted.stderr).not.toContain('warning:');
    const unset = await createToken([]);
    expect(unset.stderr).not.toContain('warning:');
  });
});
