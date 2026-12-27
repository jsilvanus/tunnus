import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createInvitation } from '../src/invitations.js';
import { setMcpIdentityMode } from '../src/mcp/identity.js';
import { startAdmin } from './helpers/admin.js';

// Restricted listings of invitations: a random order per session and listing, a cursor bound to its
// session, and references that keep working while their session lives.

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {{ ownerUserId: string, authKind: 'admin_token', authClientKey: string }} */
let scope;

beforeAll(async () => {
  t = await startAdmin({
    schema: 'invitation_refs_paging_it',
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
  const { rows } = await t.pool.query("SELECT id FROM groups WHERE name = 'rota'");
  const rota = Number(rows[0].id);
  const leaders = Number(
    (await t.pool.query("SELECT id FROM groups WHERE name = 'leaders'")).rows[0].id,
  );
  await t.pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2), ($1, $3)', [
    t.adminId,
    leaders,
    rota,
  ]);
  for (let n = 1; n <= 10; n++) {
    await createInvitation({ pool: t.pool, config: t.config }, t.adminId, {
      purpose: `Helpers ${n}`,
      groupIds: [rota],
      maxUses: n,
      days: 3 + n,
      ip: '127.0.0.1',
    });
  }
  const tok = await t.pool.query('SELECT id FROM admin_tokens WHERE user_id = $1', [t.adminId]);
  scope = { ownerUserId: t.adminId, authKind: 'admin_token', authClientKey: tok.rows[0].id };
  await setMcpIdentityMode(t.pool, scope, 'ref_only');
});

afterAll(async () => {
  await t?.close();
});

/**
 * @param {string} session
 * @param {string | undefined} [cursor]
 * @param {number} [limit]
 */
const page = (session, cursor, limit = 1) => {
  const q = new URLSearchParams({ limit: String(limit) });
  if (cursor) q.set('cursor', cursor);
  return t.api('GET', `/invitations?${q}`, {
    headers: { 'tunnus-identity-session': session },
  });
};

/** @param {string} session */
async function wholeOrder(session) {
  const order = [];
  let cursor;
  for (;;) {
    const res = await page(session, cursor, 1);
    expect(res.status).toBe(200);
    order.push(res.body.items[0]?.uses_left);
    if (!res.body.next_cursor) break;
    cursor = res.body.next_cursor;
  }
  return order;
}

describe('restricted listing of invitations: order and cursors', () => {
  it('lists every invitation in one page-by-page walk', async () => {
    expect(await wholeOrder('walk-a')).toHaveLength(10);
  });

  it('gives sessions different orders, so position does not name the same invitation', async () => {
    const a = await wholeOrder('order-a');
    const b = await wholeOrder('order-b');
    expect([...a].sort()).toEqual([...b].sort());
    expect(a).not.toEqual(b);
  });

  it('refuses a cursor from one session in another', async () => {
    const first = await page('cursor-owner');
    const cursor = first.body.next_cursor;
    expect(typeof cursor).toBe('string');
    const other = await page('cursor-other', cursor);
    expect(other.status).toBe(400);
    const same = await page('cursor-owner', cursor);
    expect(same.status).toBe(200);
  });

  it('keeps the listing working while the session lives, after a reference has been used', async () => {
    const first = await page('live-session');
    expect(first.status).toBe(200);
    // Push the references' original 24 hours into the past: the session still lives.
    await t.pool.query("UPDATE mcp_invitation_refs SET created_at = now() - interval '2 days'");
    const again = await page('live-session');
    expect(again.status).toBe(200);
    expect(again.body.items[0].reference).toMatch(/^inv:/);
  });
});
