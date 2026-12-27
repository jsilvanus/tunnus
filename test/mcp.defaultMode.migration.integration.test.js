import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startAdmin } from './helpers/admin.js';

// Migration 036 on a database at 035 (docs/mcp-unlinkable-identities.md, Upgrading). The fixtures are
// the rows an existing installation has: grants with and without the mcp scope, expired and odd ones,
// a mode chosen before the upgrade, live and revoked admin tokens.

const MIGRATION = new URL('../migrations/036_mcp_identity_mode_default.sql', import.meta.url);

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {string} */
const MISSING_USER = randomUUID();

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_default_mig_it' });
  // Back to 035: no chosen column, no 036 record, and the rows the test makes are then the old ones.
  await t.pool.query('ALTER TABLE mcp_client_settings DROP COLUMN chosen');
  await t.pool.query(
    "DELETE FROM schema_migrations WHERE name = '036_mcp_identity_mode_default.sql'",
  );
  await t.pool.query('DELETE FROM mcp_client_settings');
  await t.pool.query('DELETE FROM admin_tokens');
  await t.pool.query('DELETE FROM oidc_payloads');

  const admin = t.adminId;
  const grant = (
    /** @type {string} */ id,
    /** @type {any} */ payload,
    /** @type {string | null} */ expiresAt = null,
  ) =>
    t.pool.query(
      "INSERT INTO oidc_payloads (type, id, payload, expires_at) VALUES ('Grant', $1, $2, $3)",
      [id, JSON.stringify(payload), expiresAt],
    );
  // Grants that count: the scope word, or a resource's scope word.
  await grant('g-scope', {
    accountId: admin,
    clientId: 'app-scope',
    openid: { scope: 'openid mcp' },
  });
  await grant('g-resource', {
    accountId: admin,
    clientId: 'app-resource',
    openid: { scope: 'openid' },
    resources: { 'https://mcp.example.org/mcp': 'read mcp' },
  });
  // Grants that do not count.
  await grant(
    'g-expired',
    { accountId: admin, clientId: 'app-expired', openid: { scope: 'openid mcp' } },
    '2000-01-01T00:00:00Z',
  );
  await grant('g-no-mcp', {
    accountId: admin,
    clientId: 'app-plain',
    openid: { scope: 'openid email' },
  });
  await grant('g-substring', {
    accountId: admin,
    clientId: 'app-substring',
    openid: { scope: 'mcpx' },
  });
  await grant('g-missing-account', {
    accountId: MISSING_USER,
    clientId: 'app-gone',
    openid: { scope: 'mcp' },
  });
  // Odd payloads: none of them may fail the migration.
  await grant('g-odd-openid', { accountId: admin, clientId: 'app-odd-1', openid: 'mcp' });
  await grant('g-odd-resources', { accountId: admin, clientId: 'app-odd-2', resources: ['mcp'] });
  await grant('g-odd-no-client', { accountId: admin, openid: { scope: 'mcp' } });
  await grant('g-odd-account-number', {
    accountId: 123,
    clientId: 'app-odd-3',
    openid: { scope: 'mcp' },
  });
  await grant('g-odd-null-value', {
    accountId: admin,
    clientId: 'app-odd-4',
    resources: { 'https://x.example.org': null, 'https://y.example.org': 5 },
  });
  await t.pool.query("INSERT INTO oidc_payloads (type, id, payload) VALUES ('Session', 's1', $1)", [
    JSON.stringify({ accountId: admin, openid: { scope: 'mcp' } }),
  ]);
  await grant('g-odd-array', /** @type {any} */ (['mcp']));

  // A mode chosen before the upgrade: it stays as it is.
  await t.pool.query(
    `INSERT INTO mcp_client_settings (owner_user_id, auth_kind, auth_client_key, identity_mode)
     VALUES ($1, 'oauth', 'app-chosen', 'pseudo_ref')`,
    [admin],
  );
  await grant('g-chosen', { accountId: admin, clientId: 'app-chosen', openid: { scope: 'mcp' } });

  // Admin tokens: live (open), revoked and expired (none). The bootstrap token is live.
  for (const [label, revoked, expires] of [
    ['live', false, "now() + interval '30 days'"],
    ['revoked', true, "now() + interval '30 days'"],
    ['expired', false, "now() - interval '1 day'"],
  ]) {
    await t.pool.query(
      `INSERT INTO admin_tokens (user_id, token_hash, label, expires_at, revoked_at)
       VALUES ($1, $2, $3, ${expires}, ${revoked ? 'now()' : 'NULL'})`,
      [admin, randomUUID(), label],
    );
  }

  await t.pool.query(readFileSync(MIGRATION, 'utf8'));
});

afterAll(async () => {
  await t?.close();
});

/** @param {string} clientId */
async function rowOf(clientId) {
  const { rows } = await t.pool.query(
    `SELECT identity_mode, chosen FROM mcp_client_settings
      WHERE owner_user_id = $1 AND auth_kind = 'oauth' AND auth_client_key = $2`,
    [t.adminId, clientId],
  );
  return rows[0] ?? null;
}

describe('migration 036 on a database at 035', () => {
  it('marks a grant with the mcp scope word (openid scope or a resource) as open and not chosen', async () => {
    expect(await rowOf('app-scope')).toEqual({ identity_mode: 'open', chosen: false });
    expect(await rowOf('app-resource')).toEqual({ identity_mode: 'open', chosen: false });
  });

  it('adds nothing for an expired grant, a grant without the word, or a grant of a missing account', async () => {
    for (const id of ['app-expired', 'app-plain', 'app-substring', 'app-gone']) {
      expect(await rowOf(id), id).toBeNull();
    }
    const { rows } = await t.pool.query(
      'SELECT count(*)::int AS n FROM mcp_client_settings WHERE owner_user_id = $1 AND auth_kind = $2',
      [MISSING_USER, 'oauth'],
    );
    expect(rows[0].n).toBe(0);
  });

  it('skips odd payloads and does not fail on them: only the expected OAuth rows exist', async () => {
    const { rows } = await t.pool.query(
      "SELECT auth_client_key FROM mcp_client_settings WHERE owner_user_id = $1 AND auth_kind = 'oauth' ORDER BY 1",
      [t.adminId],
    );
    expect(rows.map((r) => r.auth_client_key)).toEqual(['app-chosen', 'app-resource', 'app-scope']);
  });

  it('keeps a mode chosen before the upgrade, and marks it chosen', async () => {
    expect(await rowOf('app-chosen')).toEqual({ identity_mode: 'pseudo_ref', chosen: true });
  });

  it('marks live admin tokens open and not chosen; revoked and expired tokens get no row', async () => {
    const { rows } = await t.pool.query(
      `SELECT t.label, s.identity_mode, s.chosen
         FROM admin_tokens t
         LEFT JOIN mcp_client_settings s
           ON s.auth_kind = 'admin_token' AND s.auth_client_key = t.id::text
        WHERE t.label IN ('live', 'revoked', 'expired')
        ORDER BY t.label`,
    );
    expect(rows).toEqual([
      { label: 'expired', identity_mode: null, chosen: null },
      { label: 'live', identity_mode: 'open', chosen: false },
      { label: 'revoked', identity_mode: null, chosen: null },
    ]);
  });

  it('runs again without change (idempotent)', async () => {
    const before = await t.pool.query('SELECT count(*)::int AS n FROM mcp_client_settings');
    await t.pool.query(readFileSync(MIGRATION, 'utf8'));
    const after = await t.pool.query('SELECT count(*)::int AS n FROM mcp_client_settings');
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });
});
