import { describe, expect, it } from 'vitest';
import express from 'express';
import { main } from '../src/cli/main.js';
import { createAdminRouter } from '../src/admin/router.js';
import { createLocalAdminFetch } from '../src/app.js';
import { hashToken } from '../src/adminTokens.js';

describe('PII-Safe CLI Identity Enforcement', () => {
  const adminUserId = '11111111-1111-4111-8111-111111111111';
  const userAId = '22222222-2222-4222-8222-222222222222';
  const userBId = '33333333-3333-4333-8333-333333333333';

  const tokenPseudoRefId = 'aaaa1111-1111-4111-8111-111111111111';
  const tokenRefOnlyId = 'bbbb2222-2222-4222-8222-222222222222';
  const tokenOpenId = 'cccc3333-3333-4333-8333-333333333333';

  const keySecret = 'test-secret-at-least-32-chars-long-12345';

  const mockUsers = [
    {
      id: adminUserId,
      email: 'admin@example.org',
      display_name: 'Admin User',
      title: 'Ylläpitäjä',
      phone_number: '+358401111111',
      status: 'active',
      is_admin: true,
      created_at: new Date('2026-01-01T00:00:00Z'),
      last_login_at: null,
      last_email_verified_at: null,
      activates_at: null,
      disables_at: null,
      disabled_at: null,
      totp_enabled: false,
      groups: ['admin'],
    },
    {
      id: userAId,
      email: 'matti.manager@example.org',
      display_name: 'Matti Manager',
      title: 'Manager',
      phone_number: '+358402222222',
      status: 'active',
      is_admin: false,
      created_at: new Date('2026-01-01T00:00:00Z'),
      last_login_at: null,
      last_email_verified_at: null,
      activates_at: null,
      disables_at: null,
      disabled_at: null,
      totp_enabled: false,
      groups: ['staff'],
    },
    {
      id: userBId,
      email: 'anna.koordinaattori@example.org',
      display_name: 'Anna Koordinaattori',
      title: 'Koordinaattori',
      phone_number: '+358403333333',
      status: 'active',
      is_admin: false,
      created_at: new Date('2026-01-01T00:00:00Z'),
      last_login_at: null,
      last_email_verified_at: null,
      activates_at: null,
      disables_at: null,
      disabled_at: null,
      totp_enabled: false,
      groups: ['koordinaattorit'],
    },
  ];

  const tokenPseudoRef = `tun_${'p'.repeat(43)}`;
  const tokenRefOnly = `tun_${'r'.repeat(43)}`;
  const tokenOpen = `tun_${'o'.repeat(43)}`;

  const mockAdminTokens = {
    [tokenPseudoRef]: {
      id: tokenPseudoRefId,
      user_id: adminUserId,
      label: 'Agent-PseudoRef',
      mode: 'pseudo_ref',
    },
    [tokenRefOnly]: {
      id: tokenRefOnlyId,
      user_id: adminUserId,
      label: 'Agent-RefOnly',
      mode: 'ref_only',
    },
    [tokenOpen]: {
      id: tokenOpenId,
      user_id: adminUserId,
      label: 'Admin-Open',
      mode: 'open',
    },
  };

  /** @type {Map<string, any>} */
  const mockRefs = new Map();

  /** @returns {any} */
  function createMockPool() {
    return {
      async query(/** @type {string} */ sql, /** @type {any[]} */ params = []) {
        // find active admin token
        if (sql.includes('FROM admin_tokens t')) {
          for (const [plain, t] of Object.entries(mockAdminTokens)) {
            const h = hashToken(plain);
            if (params[0] === h) {
              const u = /** @type {any} */ (mockUsers.find((user) => user.id === t.user_id));
              return {
                rows: [
                  {
                    id: t.id,
                    user_id: t.user_id,
                    label: t.label,
                    created_at: new Date(),
                    created_by: adminUserId,
                    expires_at: new Date(Date.now() + 86400000),
                    last_used_at: new Date(),
                    revoked_at: null,
                    revoked: false,
                    expired: false,
                    email: u.email,
                    display_name: u.display_name,
                    status: u.status,
                    is_admin: u.is_admin,
                  },
                ],
              };
            }
          }
        }

        // identity settings
        if (sql.includes('FROM mcp_client_settings')) {
          const key = params[2];
          const found = Object.values(mockAdminTokens).find((t) => t.id === key);
          return { rows: found ? [{ identity_mode: found.mode }] : [] };
        }

        // users query
        if (sql.includes('FROM users u') || sql.includes('FROM users WHERE')) {
          if (sql.includes('u.id = $1') || sql.includes('WHERE id = $1')) {
            const u = mockUsers.find((user) => user.id === params[0]);
            return { rows: u ? [u] : [] };
          }
          let rows = [...mockUsers];
          if (params[0] && typeof params[0] === 'string' && params[0] !== 'open') {
            // filter by status or id
          }
          return { rows };
        }

        // pseudonym resolution
        if (sql.includes('FROM mcp_pseudonyms p')) {
          const alias = params[1];
          if (alias === 'manager') {
            return {
              rows: [
                {
                  pseudonym_id: 'pn-1',
                  subject_id: 'subj-1',
                  tunnus_user_id: userAId,
                },
              ],
            };
          }
          return { rows: [] };
        }

        // subject query / insert
        if (sql.includes('mcp_identity_subjects')) {
          if (params[1] === userAId) return { rows: [{ id: 'subj-1', tunnus_user_id: userAId }] };
          if (params[1] === userBId) return { rows: [{ id: 'subj-2', tunnus_user_id: userBId }] };
          if (params[1] === adminUserId)
            return { rows: [{ id: 'subj-admin', tunnus_user_id: adminUserId }] };
          return { rows: [] };
        }

        // pseudonym representation (preferred pseudonym)
        if (sql.includes('SELECT pseudonym FROM mcp_pseudonyms')) {
          if (params[1] === 'subj-1' || params[1] === userAId) {
            return { rows: [{ pseudonym: 'manager' }] };
          }
          return { rows: [] };
        }

        // the session of this caller (one per key; a new one is made when none is live)
        if (sql.includes('mcp_identity_sessions')) {
          if (sql.startsWith('SELECT id, expires_at')) {
            return { rows: [{ id: 'sess-1', expires_at: new Date(Date.now() + 86400000) }] };
          }
          return { rows: [], rowCount: 0 };
        }

        // a live reference of this session for a subject, if it has one
        if (sql.includes('SELECT handle FROM mcp_identity_refs')) {
          const subjectId = params[1];
          const handle = [...mockRefs.entries()].find(([, sid]) => sid === subjectId)?.[0];
          return { rows: handle ? [{ handle }] : [] };
        }

        // create/lookup ref
        if (sql.includes('INSERT INTO mcp_identity_refs')) {
          const handle = params[4];
          const subjectId = params[3];
          mockRefs.set(handle, subjectId);
          return {
            rows: [
              {
                handle,
                subject_id: subjectId,
                expires_at: new Date(Date.now() + 86400000),
                created_at: new Date(),
              },
            ],
          };
        }

        if (sql.includes('FROM mcp_identity_refs r')) {
          if (sql.includes('r.handle = $2')) {
            const handle = params[1];
            const subjectId = mockRefs.get(handle);
            if (subjectId === 'subj-1')
              return { rows: [{ id: 'subj-1', tunnus_user_id: userAId }] };
            if (subjectId === 'subj-2')
              return { rows: [{ id: 'subj-2', tunnus_user_id: userBId }] };
            if (handle.startsWith('ref-b'))
              return { rows: [{ id: 'subj-2', tunnus_user_id: userBId }] };
          }
          if (sql.includes('r.subject_id = $4')) {
            return { rows: [] };
          }
          return { rows: [] };
        }

        // group membership
        if (
          sql.includes('FROM group_memberships') ||
          sql.includes('INSERT INTO group_memberships')
        ) {
          return { rows: [], rowCount: 1 };
        }

        // audit
        if (sql.includes('INSERT INTO audit')) {
          return { rows: [], rowCount: 1 };
        }

        return { rows: [] };
      },
    };
  }

  /**
   * @param {string} token
   * @param {any[]} [outputCollector]
   * @returns {{ io: any, out: any[], errText: any[] }}
   */
  function createTestIo(token, outputCollector) {
    /** @type {any[]} */
    const out = [];
    /** @type {any[]} */
    const errText = [];
    return {
      io: {
        env: {
          TUNNUS_URL: 'https://id.example.org',
          TUNNUS_ADMIN_TOKEN: token,
        },
        stdout: {
          write(/** @type {any} */ t) {
            out.push(t);
            outputCollector?.push(t);
          },
        },
        stderr: {
          write(/** @type {any} */ t) {
            errText.push(t);
          },
        },
        isTTY: true,
      },
      out,
      errText,
    };
  }

  /** @param {any} pool */
  function setupAdminFetch(pool) {
    const app = express();
    const router = createAdminRouter(
      /** @type {any} */ ({
        config: {
          issuer: 'https://id.example.org',
          keyEncryptionSecret: keySecret,
          adminValidateResponses: false,
        },
        pool,
        reloadKeys: async () => {},
      }),
    );
    app.use('/admin/api/v1', router);
    return createLocalAdminFetch(router, 'https://id.example.org/admin/api/v1');
  }

  it('tunnus users list --json in pseudo_ref mode sanitizes direct PII and projects pseudonyms', async () => {
    const pool = createMockPool();
    const fetch = setupAdminFetch(pool);
    const { io, out } = createTestIo(tokenPseudoRef);
    io.fetch = fetch;

    const exitCode = await main(['users', 'list', '--json'], io);
    expect(exitCode).toBe(0);

    const result = JSON.parse(out.join(''));
    expect(result.items).toBeDefined();
    expect(result.items.length).toBeGreaterThanOrEqual(2);

    // A listing gives references of this session, never pseudonyms (docs/mcp-unlinkable-identities.md).
    expect(
      result.items.every(
        (/** @type {any} */ u) => u.id === 'self' || String(u.id).startsWith('ref:'),
      ),
    ).toBe(true);
    expect(result.items.some((/** @type {any} */ u) => String(u.id).startsWith('pseudo:'))).toBe(
      false,
    );
    const userA = result.items.find((/** @type {any} */ u) => u.id !== 'self');
    expect(userA).toBeDefined();
    expect(userA).not.toHaveProperty('email');
    expect(userA).not.toHaveProperty('display_name');
    expect(userA).not.toHaveProperty('phone_number');
    expect(userA).not.toHaveProperty('title');
    expect(userA.status).toBe('active');

    // Entire output must NOT contain real emails or UUIDs of user A and B
    const fullText = out.join('');
    expect(fullText).not.toContain('matti.manager@example.org');
    expect(fullText).not.toContain('anna.koordinaattori@example.org');
    expect(fullText).not.toContain(userAId);
    expect(fullText).not.toContain(userBId);
  });

  it('tunnus users list table output in restricted mode suppresses PII columns', async () => {
    const pool = createMockPool();
    const fetch = setupAdminFetch(pool);
    const { io, out } = createTestIo(tokenPseudoRef);
    io.fetch = fetch;

    const exitCode = await main(['users', 'list'], io);
    expect(exitCode).toBe(0);

    const text = out.join('');
    const firstLine = text.split('\n')[0];
    const columns = firstLine.trim().split(/\s{2,}/);
    expect(columns).toContain('id');
    expect(columns).not.toContain('email');
    expect(columns).not.toContain('display_name');
    expect(columns).not.toContain('phone_number');
    expect(text).not.toContain('pseudo:manager');
    expect(text).toContain('ref:');
  });

  it('tunnus users get with pseudo:<alias> resolves and returns sanitized user', async () => {
    const pool = createMockPool();
    const fetch = setupAdminFetch(pool);
    const { io, out } = createTestIo(tokenPseudoRef);
    io.fetch = fetch;

    const exitCode = await main(['users', 'get', 'pseudo:manager', '--json'], io);
    expect(exitCode).toBe(0);

    const user = JSON.parse(out.join(''));
    expect(user.id).toBe('pseudo:manager');
    expect(user).not.toHaveProperty('email');
    expect(user).not.toHaveProperty('display_name');
    expect(user).not.toHaveProperty('phone_number');
    expect(out.join('')).not.toContain('matti.manager@example.org');
  });

  it('rejects direct email and name search in restricted mode', async () => {
    const pool = createMockPool();
    const fetch = setupAdminFetch(pool);
    const { io, errText } = createTestIo(tokenPseudoRef);
    io.fetch = fetch;

    const exitCode = await main(['users', 'list', '--email', 'matti@example.org'], io);
    expect(exitCode).toBe(1);
    expect(errText.join('')).toContain(
      'Search by direct email or name is disabled in restricted identity mode',
    );
  });

  it('in ref_only mode, pseudonym inputs are rejected and only ref: handles are accepted', async () => {
    const pool = createMockPool();
    const fetch = setupAdminFetch(pool);
    const { io, errText } = createTestIo(tokenRefOnly);
    io.fetch = fetch;

    const badCode = await main(['users', 'get', 'pseudo:manager'], io);
    expect(badCode).toBe(1);
    expect(errText.join('')).toContain('Pseudonym inputs are not allowed in ref_only mode');
  });
});
