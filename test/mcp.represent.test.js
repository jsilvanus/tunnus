import { describe, expect, it } from 'vitest';
import { REDACTED_MCP_USER, representMcpUser } from '../src/mcp/identity.js';

const SCOPE = /** @type {{ ownerUserId: string, authKind: 'oauth', authClientKey: string }} */ ({
  ownerUserId: '11111111-1111-4111-8111-111111111111',
  authKind: 'oauth',
  authClientKey: 'mcp',
});
const AGENT_ID = '22222222-2222-4222-8222-222222222222';
const PERSON_ID = '33333333-3333-4333-8333-333333333333';

/**
 * A pool that knows one person and an agent. Records every statement, so a test can prove that
 * no identity subject was created for an agent.
 */
function createPool() {
  /** @type {string[]} */
  const sqls = [];
  const pool = /** @type {any} */ ({
    sqls,
    query: async (/** @type {string} */ sql, /** @type {any[]} */ params = []) => {
      sqls.push(sql);
      if (sql.includes('FROM users WHERE id = $1 AND account_type')) {
        return { rows: params[0] === PERSON_ID ? [{ '?column?': 1 }] : [] };
      }
      if (sql.includes('INSERT INTO mcp_identity_subjects')) {
        return {
          rows: [{ id: 'subject-1', owner_user_id: SCOPE.ownerUserId, tunnus_user_id: PERSON_ID }],
        };
      }
      if (sql.includes('SELECT pseudonym FROM mcp_pseudonyms'))
        return { rows: [{ pseudonym: 'Alias' }] };
      return { rows: [] };
    },
  });
  return pool;
}

describe('representMcpUser in restricted modes', () => {
  it('represents an agent as the fixed redacted value and creates no identity subject', async () => {
    for (const mode of /** @type {const} */ (['pseudo_ref', 'ref_only'])) {
      const pool = createPool();
      // An agent has no row in the person query, so it takes the redacted path.
      expect(await representMcpUser(pool, SCOPE, AGENT_ID, mode)).toBe(REDACTED_MCP_USER);
      expect(
        pool.sqls.some((/** @type {string} */ sql) => sql.includes('mcp_identity_subjects')),
      ).toBe(false);
    }
  });

  it('represents an unknown or malformed id the same way, without touching the database', async () => {
    const pool = createPool();
    expect(await representMcpUser(pool, SCOPE, 'not-a-uuid', 'pseudo_ref')).toBe(REDACTED_MCP_USER);
    expect(pool.sqls).toHaveLength(0);
  });

  it('still represents a person through a subject', async () => {
    const pool = createPool();
    expect(await representMcpUser(pool, SCOPE, PERSON_ID, 'pseudo_ref')).toBe('pseudo:Alias');
  });
});
