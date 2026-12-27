import { describe, expect, it } from 'vitest';
import { createIdentityContext, REDACTED_MCP_USER } from '../src/mcp/identity.js';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const SCOPE = /** @type {{ ownerUserId: string, authKind: 'oauth', authClientKey: string }} */ ({
  ownerUserId: OWNER_ID,
  authKind: 'oauth',
  authClientKey: 'mcp',
});
const AGENT_ID = '22222222-2222-4222-8222-222222222222';
const PERSON_ID = '33333333-3333-4333-8333-333333333333';

/**
 * A pool that knows one person and an agent. It records every statement, and it keeps one session
 * and one reference in memory, so the representation can be followed through.
 */
function createPool() {
  /** @type {string[]} */
  const sqls = [];
  /** @type {string | null} */
  let handle = null;
  const pool = /** @type {any} */ ({
    sqls,
    query: async (/** @type {string} */ sql, /** @type {any[]} */ params = []) => {
      sqls.push(sql);
      if (sql.includes('FROM users WHERE id = $1 AND account_type')) {
        return { rows: params[0] === PERSON_ID ? [{ '?column?': 1 }] : [] };
      }
      if (sql.includes('INSERT INTO mcp_identity_subjects')) {
        return { rows: [{ id: 'subject-1', owner_user_id: OWNER_ID, tunnus_user_id: PERSON_ID }] };
      }
      if (sql.includes('FROM mcp_identity_sessions') && sql.includes('SELECT id, expires_at')) {
        return { rows: [{ id: 'session-1', expires_at: new Date(Date.now() + 60_000) }] };
      }
      if (sql.includes('INSERT INTO mcp_identity_refs')) {
        handle = 'handle-1';
        return { rows: [] };
      }
      if (sql.includes('SELECT handle FROM mcp_identity_refs')) {
        return { rows: handle ? [{ handle }] : [] };
      }
      return { rows: [] };
    },
  });
  return pool;
}

describe('identity representation in restricted modes', () => {
  it('represents an agent as the fixed redacted value and creates no identity subject', async () => {
    for (const mode of /** @type {const} */ (['pseudo_ref', 'ref_only'])) {
      const pool = createPool();
      const ctx = await createIdentityContext(pool, { scope: SCOPE, mode, sessionKey: 'a' });
      // An agent has no row in the person query, so it takes the redacted path.
      expect(await ctx.begin().representUser(AGENT_ID)).toBe(REDACTED_MCP_USER);
      expect(
        pool.sqls.some((/** @type {string} */ sql) => sql.includes('mcp_identity_subjects')),
      ).toBe(false);
    }
  });

  it('represents an unknown or malformed id the same way, without touching the database', async () => {
    const pool = createPool();
    const ctx = await createIdentityContext(pool, {
      scope: SCOPE,
      mode: 'pseudo_ref',
      sessionKey: 'a',
    });
    expect(await ctx.begin().representUser('not-a-uuid')).toBe(REDACTED_MCP_USER);
    expect(pool.sqls).toHaveLength(0);
  });

  it('represents the owner as self, with no identity subject', async () => {
    const pool = createPool();
    const ctx = await createIdentityContext(pool, {
      scope: SCOPE,
      mode: 'pseudo_ref',
      sessionKey: 'a',
    });
    expect(await ctx.begin().representUser(OWNER_ID)).toBe('self');
    expect(
      pool.sqls.some((/** @type {string} */ sql) => sql.includes('mcp_identity_subjects')),
    ).toBe(false);
  });

  it('represents a person as a reference of the session, and one reference for one person per call', async () => {
    const pool = createPool();
    const ctx = await createIdentityContext(pool, {
      scope: SCOPE,
      mode: 'pseudo_ref',
      sessionKey: 'a',
    });
    const call = ctx.begin();
    const [first, second] = await Promise.all([
      call.representUser(PERSON_ID),
      call.representUser(PERSON_ID),
    ]);
    expect(first).toBe('ref:handle-1');
    expect(second).toBe(first);
  });

  it('refuses references when the client keeps no session', async () => {
    const pool = createPool();
    const ctx = await createIdentityContext(pool, {
      scope: SCOPE,
      mode: 'pseudo_ref',
      sessionKey: null,
    });
    await expect(ctx.begin().representUser(PERSON_ID)).rejects.toMatchObject({
      code: 'identity_session_required',
    });
  });
});
