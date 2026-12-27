import { describe, expect, it } from 'vitest';
import { grantReachesAdminMcp } from '../src/mcp/adminGrants.js';

const RESOURCE = 'https://id.example.org/mcp';

describe('grantReachesAdminMcp', () => {
  it('is true when the admin address lists the mcp scope word', () => {
    expect(grantReachesAdminMcp({ resources: { [RESOURCE]: 'mcp' } }, RESOURCE)).toBe(true);
    expect(grantReachesAdminMcp({ resources: { [RESOURCE]: 'read mcp write' } }, RESOURCE)).toBe(
      true,
    );
  });

  it('is false for another address, even with the mcp scope word', () => {
    expect(
      grantReachesAdminMcp({ resources: { 'https://other.example.org/mcp': 'mcp' } }, RESOURCE),
    ).toBe(false);
    expect(grantReachesAdminMcp({ openid: { scope: 'openid mcp' }, resources: {} }, RESOURCE)).toBe(
      false,
    );
  });

  it('is false when the scope is only a substring of the word', () => {
    expect(grantReachesAdminMcp({ resources: { [RESOURCE]: 'mcpx' } }, RESOURCE)).toBe(false);
    expect(grantReachesAdminMcp({ resources: { [RESOURCE]: 'xmcp' } }, RESOURCE)).toBe(false);
  });

  it('needs the exact address, not a prefix or a longer path', () => {
    expect(grantReachesAdminMcp({ resources: { [`${RESOURCE}/x`]: 'mcp' } }, RESOURCE)).toBe(false);
    expect(grantReachesAdminMcp({ resources: { [RESOURCE.slice(0, -4)]: 'mcp' } }, RESOURCE)).toBe(
      false,
    );
  });

  it('ignores an inherited property named like the address', () => {
    const resources = Object.create({ [RESOURCE]: 'mcp' });
    expect(grantReachesAdminMcp({ resources }, RESOURCE)).toBe(false);
  });

  it('gives false for odd payloads', () => {
    for (const payload of [
      null,
      undefined,
      'mcp',
      ['mcp'],
      { resources: null },
      { resources: [RESOURCE] },
      { resources: 'mcp' },
      { resources: { [RESOURCE]: null } },
      { resources: { [RESOURCE]: 5 } },
      { resources: { [RESOURCE]: ['mcp'] } },
      { openid: 'mcp' },
    ]) {
      expect(grantReachesAdminMcp(payload, RESOURCE), JSON.stringify(payload)).toBe(false);
    }
  });

  it('gives false for an empty address', () => {
    expect(grantReachesAdminMcp({ resources: { '': 'mcp' } }, '')).toBe(false);
    expect(
      grantReachesAdminMcp({ resources: { [RESOURCE]: 'mcp' } }, /** @type {any} */ (undefined)),
    ).toBe(false);
  });
});
