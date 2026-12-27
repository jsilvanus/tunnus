import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeUnreachableUnchosenOauthSettings } from '../src/mcp/adminGrants.js';
import { startAdmin } from './helpers/admin.js';

// Startup cleanup of never-chosen OAuth identity settings (src/mcp/adminGrants.js). Migration 036
// wrote them for every MCP grant, also for clients that cannot reach the admin MCP.

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {string} */
let resourceUrl;
/** @type {string} */
let adminTokenRowId;

/**
 * @param {string} id
 * @param {any} payload
 * @param {string | null} [expiresAt]
 */
async function grant(id, payload, expiresAt = null) {
  await t.pool.query(
    "INSERT INTO oidc_payloads (type, id, payload, expires_at) VALUES ('Grant', $1, $2, $3)",
    [id, JSON.stringify(payload), expiresAt],
  );
}

/**
 * @param {string} clientId
 * @param {boolean} chosen
 */
async function setting(clientId, chosen) {
  await t.pool.query(
    `INSERT INTO mcp_client_settings (owner_user_id, auth_kind, auth_client_key, identity_mode, chosen)
     VALUES ($1, 'oauth', $2, 'open', $3)`,
    [t.adminId, clientId, chosen],
  );
}

/** @param {string} clientId */
async function exists(clientId) {
  const { rows } = await t.pool.query(
    "SELECT 1 FROM mcp_client_settings WHERE owner_user_id = $1 AND auth_kind = 'oauth' AND auth_client_key = $2",
    [t.adminId, clientId],
  );
  return rows.length === 1;
}

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_admin_grants_cleanup_it', env: { MCP_ENABLED: 'true' } });
  resourceUrl = t.config.mcp.resourceUrl;
  const admin = t.adminId;

  // Never chosen, no grant at all: removed.
  await setting('cl-none', false);
  // Chosen by the owner, no grant: kept (the owner decided).
  await setting('cl-chosen', true);
  // Never chosen, with a grant that reaches the admin MCP: kept.
  await setting('cl-proper', false);
  await grant('g-proper', {
    accountId: admin,
    clientId: 'cl-proper',
    openid: { scope: 'openid mcp' },
    resources: { [resourceUrl]: 'mcp' },
  });
  // Never chosen, with a grant for another address only: removed.
  await setting('cl-other', false);
  await grant('g-other', {
    accountId: admin,
    clientId: 'cl-other',
    openid: { scope: 'openid mcp' },
    resources: { 'https://other.example.org/mcp': 'mcp' },
  });
  // Never chosen, with a grant whose scope on the admin address is only a substring: removed.
  await setting('cl-substring', false);
  await grant('g-substring', {
    accountId: admin,
    clientId: 'cl-substring',
    resources: { [resourceUrl]: 'mcpx' },
  });
  // Never chosen, with a grant that has expired: removed.
  await setting('cl-expired', false);
  await grant(
    'g-expired',
    {
      accountId: admin,
      clientId: 'cl-expired',
      openid: { scope: 'openid mcp' },
      resources: { [resourceUrl]: 'mcp' },
    },
    '2000-01-01T00:00:00Z',
  );
  // Never chosen, with odd payloads only: removed, and the odd payloads raise no error.
  await setting('cl-odd', false);
  await grant('g-odd-array', { accountId: admin, clientId: 'cl-odd', resources: [resourceUrl] });
  await grant('g-odd-null', { accountId: admin, clientId: 'cl-odd', resources: null });
  await grant('g-odd-string', 'mcp');
  await grant('g-odd-number', {
    accountId: admin,
    clientId: 'cl-odd',
    resources: { [resourceUrl]: 5 },
  });
  // Never chosen, with a valid grant next to an odd one: kept.
  await setting('cl-mixed', false);
  await grant('g-mixed-odd', { accountId: admin, clientId: 'cl-mixed', resources: ['x'] });
  await grant('g-mixed', {
    accountId: admin,
    clientId: 'cl-mixed',
    resources: { [resourceUrl]: 'openid mcp' },
  });

  // An admin token row, never chosen: never removed by this cleanup.
  const token = await t.pool.query(
    `INSERT INTO admin_tokens (user_id, token_hash, label, expires_at)
     VALUES ($1, $2, 'cleanup', now() + interval '30 days') RETURNING id`,
    [admin, randomUUID()],
  );
  adminTokenRowId = String(token.rows[0].id);
  await t.pool.query(
    `INSERT INTO mcp_client_settings (owner_user_id, auth_kind, auth_client_key, identity_mode, chosen)
     VALUES ($1, 'admin_token', $2, 'open', false)`,
    [admin, adminTokenRowId],
  );
});

afterAll(async () => {
  await t?.close();
});

describe('removeUnreachableUnchosenOauthSettings', () => {
  it('does nothing when MCP OAuth is off or the admin MCP address is empty', async () => {
    expect(
      await removeUnreachableUnchosenOauthSettings(t.pool, { oauthEnabled: false, resourceUrl }),
    ).toBe(0);
    expect(
      await removeUnreachableUnchosenOauthSettings(t.pool, { oauthEnabled: true, resourceUrl: '' }),
    ).toBe(0);
    expect(await exists('cl-none')).toBe(true);
  });

  it('removes a never-chosen row whose client has no grant that reaches the admin MCP', async () => {
    const removed = await removeUnreachableUnchosenOauthSettings(t.pool, {
      oauthEnabled: true,
      resourceUrl,
    });
    // cl-none, cl-other, cl-substring, cl-expired, cl-odd
    expect(removed).toBe(5);
    for (const id of ['cl-none', 'cl-other', 'cl-substring', 'cl-expired', 'cl-odd']) {
      expect(await exists(id), id).toBe(false);
    }
  });

  it('keeps a row chosen by the owner, even with no grant', async () => {
    expect(await exists('cl-chosen')).toBe(true);
  });

  it('keeps a never-chosen row whose client has a grant that reaches the admin MCP', async () => {
    expect(await exists('cl-proper')).toBe(true);
    expect(await exists('cl-mixed')).toBe(true);
  });

  it('keeps admin token rows, whatever their chosen flag', async () => {
    const { rows } = await t.pool.query(
      "SELECT chosen FROM mcp_client_settings WHERE auth_kind = 'admin_token' AND auth_client_key = $1",
      [adminTokenRowId],
    );
    expect(rows).toEqual([{ chosen: false }]);
  });

  it('deletes nothing on a second run', async () => {
    expect(
      await removeUnreachableUnchosenOauthSettings(t.pool, { oauthEnabled: true, resourceUrl }),
    ).toBe(0);
  });

  it('removes a never-chosen row once its grant has expired', async () => {
    await setting('cl-late-expiry', false);
    await grant(
      'g-late-expiry',
      { accountId: t.adminId, clientId: 'cl-late-expiry', resources: { [resourceUrl]: 'mcp' } },
      new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    );
    expect(
      await removeUnreachableUnchosenOauthSettings(t.pool, { oauthEnabled: true, resourceUrl }),
    ).toBe(0);
    await t.pool.query(
      "UPDATE oidc_payloads SET expires_at = '2000-01-01T00:00:00Z' WHERE id = 'g-late-expiry'",
    );
    expect(
      await removeUnreachableUnchosenOauthSettings(t.pool, { oauthEnabled: true, resourceUrl }),
    ).toBe(1);
    expect(await exists('cl-late-expiry')).toBe(false);
  });
});
