import { describe, expect, it } from 'vitest';
import { resolveStoredSubject } from '../src/mcp/identity.js';
import { handlers as userHandlers } from '../src/admin/handlers/users.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const SUBJECT = '33333333-3333-4333-8333-333333333333';

/**
 * A pool whose subject table holds one subject with the given link and label.
 * @param {{ tunnus_user_id?: string | null, label?: string }} subject
 * @param {{ onInsert?: (params: any[]) => void, onLink?: (params: any[]) => void }} [hooks]
 */
function mockPool(subject, hooks = {}) {
  /** @type {any} */
  const client = {
    async query(/** @type {string} */ sql, /** @type {any[]} */ params) {
      if (sql.includes('INSERT INTO users')) {
        hooks.onInsert?.(params);
        return { rows: [{ id: 'new-user-123' }] };
      }
      if (sql.includes('UPDATE mcp_identity_subjects')) {
        hooks.onLink?.(params);
        return { rows: [{ id: params[1], tunnus_user_id: params[0] }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  /** @type {any} */
  const pool = {
    async connect() {
      return client;
    },
    async query(/** @type {string} */ sql, /** @type {any[]} */ params) {
      if (sql.includes('FROM mcp_identity_subjects WHERE id')) {
        if (params[0] !== SUBJECT || params[1] !== OWNER) return { rows: [] };
        return {
          rows: [
            {
              id: SUBJECT,
              owner_user_id: OWNER,
              tunnus_user_id: subject.tunnus_user_id ?? null,
              label: subject.label ?? '',
              notes: '',
            },
          ],
        };
      }
      if (sql.includes('WHERE u.id = $1')) {
        return {
          rows: [
            {
              id: 'new-user-123',
              email: 'kerttu@example.org',
              display_name: 'Kerttu Koordinaattori',
              status: 'active',
              is_admin: false,
              created_at: new Date(),
              groups: ['user'],
            },
          ],
        };
      }
      return { rows: [] };
    },
  };
  return pool;
}

/**
 * @param {any} pool
 * @param {Record<string, unknown>} body
 * @returns {any}
 */
function ctxFor(pool, body) {
  return {
    pool,
    config: { defaultGroups: ['user'] },
    actor: { userId: OWNER },
    identityScope: { ownerUserId: OWNER, authKind: 'oauth', authClientKey: 'client-xyz' },
    identityMode: 'pseudo_ref',
    body,
    params: {},
    query: {},
  };
}

describe('resolveStoredSubject', () => {
  it('returns the owner subject for subject:<id>', async () => {
    const subject = await resolveStoredSubject(
      mockPool({ label: 'Kerttu Koordinaattori <kerttu@example.org>' }),
      OWNER,
      `subject:${SUBJECT}`,
    );
    expect(subject).toMatchObject({ id: SUBJECT, tunnus_user_id: null });
  });

  it('refuses anything else, and a subject of another owner', async () => {
    const pool = mockPool({});
    await expect(resolveStoredSubject(pool, OWNER, 'pseudo:kerttu')).rejects.toThrow(
      'Unknown or expired user reference',
    );
    await expect(resolveStoredSubject(pool, OWNER, 'subject:not-a-uuid')).rejects.toThrow(
      'Unknown or expired user reference',
    );
    await expect(
      resolveStoredSubject(pool, '22222222-2222-4222-8222-222222222222', `subject:${SUBJECT}`),
    ).rejects.toThrow('Unknown or expired user reference');
  });
});

describe('createUser handler with a stored subject', () => {
  it('creates the user from the subject, deriving email and name from its label, and links it', async () => {
    /** @type {any[]} */
    const linked = [];
    const pool = mockPool(
      { label: 'Kerttu Koordinaattori <kerttu@example.org>' },
      { onLink: (params) => linked.push(params) },
    );
    const res = /** @type {any} */ (
      await userHandlers.createUser(ctxFor(pool, { ref: `subject:${SUBJECT}` }))
    );
    expect(res.status).toBe(201);
    expect(res.body.email).toBe('kerttu@example.org');
    expect(res.body.display_name).toBe('Kerttu Koordinaattori');
    expect(linked).toEqual([['new-user-123', SUBJECT, OWNER]]);
  });

  it('accepts the subject in the e-mail field and derives the address from its label', async () => {
    /** @type {any[]} */
    const inserted = [];
    const pool = mockPool(
      { label: 'Pekka <pekka@example.org>' },
      { onInsert: (params) => inserted.push(params) },
    );
    const res = await userHandlers.createUser(
      ctxFor(pool, { email: `subject:${SUBJECT}`, display_name: 'Pekka Pelle' }),
    );
    expect(res.status).toBe(201);
    expect(inserted[0][0]).toBe('pekka@example.org');
    expect(inserted[0][1]).toBe('Pekka Pelle');
  });

  it('rejects a subject that is already linked to a user', async () => {
    const pool = mockPool({ tunnus_user_id: '22222222-2222-4222-8222-222222222222', label: 'x' });
    await expect(
      userHandlers.createUser(ctxFor(pool, { ref: `subject:${SUBJECT}` })),
    ).rejects.toThrow('This identity is already linked to a Tunnus account');
  });

  it('rejects when there is no address and the label has none', async () => {
    const pool = mockPool({ label: 'Only A Name Without Email' });
    await expect(
      userHandlers.createUser(ctxFor(pool, { ref: `subject:${SUBJECT}` })),
    ).rejects.toThrow(
      'Email is required when reference identity label does not contain a valid email address',
    );
  });
});
