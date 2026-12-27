import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { clientOperations } from '../src/client/operations.js';
import { createInvitation } from '../src/invitations.js';
import {
  assertIdentityAnnotations,
  hashIdentitySession,
  setMcpIdentityMode,
} from '../src/mcp/identity.js';
import { restrictedView } from '../src/mcp/server.js';
import { startAdmin } from './helpers/admin.js';

// Restricted identity modes: a leader's list of invitations is references of this session, with no
// id, inviter, purpose or date. A reference revokes an invitation only in the session that holds it.

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {{ ownerUserId: string, authKind: 'admin_token', authClientKey: string }} */
let scope;
const PURPOSE = 'Sound desk helpers for autumn';
const spec = loadSpec();
const ops = clientOperations(spec);
const opOf = (/** @type {string} */ id) => ops.find((o) => o.operationId === id);
/** @type {string[]} */
const rawIds = [];

beforeAll(async () => {
  t = await startAdmin({
    schema: 'invitation_refs_it',
    hostname: 'localhost',
    env: {
      MCP_ENABLED: 'true',
      PASSKEYS_ENABLED: 'true',
      PASSKEY_RP_ID: 'localhost',
      INVITES_ENABLED: 'true',
      INVITE_GROUPS: 'leaders',
    },
  });
  await t.pool.query(
    "INSERT INTO groups (name, description, invitable) VALUES ('leaders', 'leaders', false), ('rota', 'rota', true)",
  );
  const gid = async (/** @type {string} */ name) =>
    Number((await t.pool.query('SELECT id FROM groups WHERE name = $1', [name])).rows[0].id);
  for (const name of ['leaders', 'rota']) {
    await t.pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)', [
      t.adminId,
      await gid(name),
    ]);
  }
  const rota = await gid('rota');
  for (const days of [5, 9]) {
    const made = await createInvitation({ pool: t.pool, config: t.config }, t.adminId, {
      purpose: PURPOSE,
      groupIds: [rota],
      maxUses: 3,
      days,
      ip: '127.0.0.1',
    });
    rawIds.push(made.id);
  }
  const { rows } = await t.pool.query('SELECT id FROM admin_tokens WHERE user_id = $1', [
    t.adminId,
  ]);
  scope = { ownerUserId: t.adminId, authKind: 'admin_token', authClientKey: rows[0].id };
});

afterAll(async () => {
  await t?.close();
});

/** @param {string} session */
const list = (session) =>
  t.api('GET', '/invitations', { headers: { 'tunnus-identity-session': session } });

/** @param {string} method @param {string} path @param {string} session */
const act = (method, path, session) =>
  t.api(method, path, { headers: { 'tunnus-identity-session': session } });

describe('the invitation list in restricted identity modes', () => {
  it('open mode keeps the full list', async () => {
    await setMcpIdentityMode(t.pool, scope, 'open');
    const res = await t.api('GET', '/invitations');
    expect(res.status).toBe(200);
    expect(res.body.items[0]).toHaveProperty('id');
    expect(res.body.items[0]).toHaveProperty('inviter_id');
    expect(res.body.items[0]).toHaveProperty('purpose', PURPOSE);
  });

  it('ref_only lists references of this session, with no id, inviter, purpose or date', async () => {
    await setMcpIdentityMode(t.pool, scope, 'ref_only');
    const res = await list('session-a');
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(PURPOSE);
    expect(text).not.toContain(t.adminId);
    for (const id of rawIds) expect(text).not.toContain(id);
    for (const item of res.body.items) {
      expect(item.reference).toMatch(/^inv:/);
      expect(item.by_self).toBe(true);
      expect(item.groups).toEqual(['rota']);
      expect(item.uses_left).toBe(3);
      expect(Number.isInteger(item.expires_in_days)).toBe(true);
      expect(item.expires_in_days).toBeLessThanOrEqual(9);
      expect(Object.keys(item).sort()).toEqual(
        ['by_self', 'expires_in_days', 'groups', 'reference', 'state', 'uses_left'].sort(),
      );
    }
  });

  it('gives another session different references, which share nothing', async () => {
    const a = (await list('session-a')).body.items.map((/** @type {any} */ i) => i.reference);
    const b = (await list('session-b')).body.items.map((/** @type {any} */ i) => i.reference);
    expect(a.some((/** @type {string} */ ref) => b.includes(ref))).toBe(false);
  });

  it('revokes an invitation by its reference in the session that holds it', async () => {
    const [first] = (await list('session-a')).body.items;
    const res = await act(
      'DELETE',
      `/invitations/${encodeURIComponent(first.reference)}`,
      'session-a',
    );
    expect(res.status).toBe(204);
    const { rows } = await t.pool.query(
      'SELECT count(*)::int AS n FROM invitations WHERE revoked_at IS NOT NULL',
    );
    expect(rows[0].n).toBe(1);
  });

  it('refuses a raw invitation id and a reference of another session', async () => {
    const other = (await list('session-b')).body.items.find((/** @type {any} */ i) => i.reference);
    const raw = await act('DELETE', `/invitations/${rawIds[1]}`, 'session-a');
    expect(raw.status).not.toBe(204);
    const foreign = await act(
      'DELETE',
      `/invitations/${encodeURIComponent(other.reference)}`,
      'session-a',
    );
    expect(foreign.status).not.toBe(204);
    const { rows } = await t.pool.query(
      'SELECT count(*)::int AS n FROM invitations WHERE revoked_at IS NULL',
    );
    expect(rows[0].n).toBe(1);
  });

  it('shows a staged revoke by reference only in the session that staged it', () => {
    const keyA = 'session-a';
    const item = {
      id: 'entry-1',
      operationId: 'revokeInvitation',
      command: 'invitations revoke',
      summary: 'Revoke an invitation',
      stagedAt: '2026-12-27T10:00:00Z',
      params: { invitationId: rawIds[0] },
      body: undefined,
      identity: {
        session: hashIdentitySession(keyA),
        params: { invitationId: 'inv:abc' },
        body: undefined,
        labels: {},
      },
    };
    const own = restrictedView(item, {
      mode: 'ref_only',
      sessionHash: hashIdentitySession(keyA),
      currentLabels: null,
      op: opOf('revokeInvitation'),
    });
    expect(own.params.invitationId).toBe('inv:abc');
    const other = restrictedView(item, {
      mode: 'ref_only',
      sessionHash: hashIdentitySession('session-b'),
      currentLabels: null,
      op: opOf('revokeInvitation'),
    });
    expect(other.params.invitationId).toBe('redacted');
    expect(JSON.stringify([own, other])).not.toContain(rawIds[0]);
  });

  it('the restricted listing schema carries no identity fields', () => {
    expect(() =>
      assertIdentityAnnotations(/** @type {any} */ (opOf('listInvitations')).responseSchema),
    ).not.toThrow();
  });
});
