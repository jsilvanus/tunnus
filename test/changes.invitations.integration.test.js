import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { clientOperations } from '../src/client/operations.js';
import { entryHash } from '../src/mcp/entries.js';
import { stageDbMcpAction } from '../src/mcp/dbState.js';
import { COOKIE_FRESH } from '../src/web/accountSession.js';
import { csrfToken, seal } from '../src/web/sealed.js';
import { startAdmin } from './helpers/admin.js';

/**
 * A staged invitation, run on the Changes page through the whole app: the sign-in's fresh proof, the
 * leader rules, and the link shown only to the account that ran it.
 */

const spec = loadSpec();
const opsById = new Map(clientOperations(spec).map((o) => [o.operationId, o]));

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {Record<string, number>} */
const gid = {};
let leaderId = '';
let otherLeaderId = '';
let adminOnlyId = '';

beforeAll(async () => {
  t = await startAdmin({
    schema: 'changes_invites_it',
    hostname: 'localhost',
    env: {
      MCP_ENABLED: 'true',
      PASSKEYS_ENABLED: 'true',
      PASSKEY_RP_ID: 'localhost',
      INVITES_ENABLED: 'true',
      INVITE_GROUPS: 'leaders',
    },
  });
  for (const name of ['leaders', 'rota']) {
    const { rows } = await t.pool.query(
      'INSERT INTO groups (name, description, invitable) VALUES ($1, $1, $2) RETURNING id',
      [name, name === 'rota'],
    );
    gid[name] = Number(rows[0].id);
  }
  // The admin running the page must be a staff member; the leader group decides who may invite.
  leaderId = await makeAdmin('leader.run@example.org', ['leaders', 'rota']);
  otherLeaderId = await makeAdmin('other.run@example.org', ['leaders', 'rota']);
  adminOnlyId = await makeAdmin('admin.only@example.org', []);
});

afterAll(async () => {
  await t?.close();
});

/** @param {string} email @param {string[]} groups */
async function makeAdmin(email, groups) {
  const created = await t.api('POST', '/users', { body: { email, display_name: email } });
  expect(created.status).toBe(201);
  const id = /** @type {string} */ (created.body.id);
  await t.pool.query('UPDATE users SET is_admin = true WHERE id = $1', [id]);
  for (const name of groups) {
    await t.pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)', [
      id,
      gid[name],
    ]);
  }
  return id;
}

/**
 * A browser session for a person. `fresh`: the browser also carries the fresh proof (a passkey sign-in).
 * @param {string} userId @param {boolean} fresh
 */
function session(userId, fresh) {
  const secret = t.config.keyEncryptionSecret;
  const sid = `changes-inv-${userId}`;
  const parts = [
    `tunnus_account=${seal(secret, 'account-session', { userId, sid, exp: Date.now() + 3600_000 })}`,
  ];
  if (fresh) {
    parts.push(
      `${COOKIE_FRESH}=${seal(secret, 'account-fresh', { userId, exp: Date.now() + 600_000 })}`,
    );
  }
  return { cookie: parts.join('; '), csrf: csrfToken(secret, sid) };
}

/**
 * Stage a create through the same store the MCP server uses, for `userId`'s list.
 * @param {string} userId
 */
async function stage(userId) {
  const op = /** @type {any} */ (opsById.get('createInvitation'));
  const res = await stageDbMcpAction(t.pool, {
    userId,
    action: {
      operationId: 'createInvitation',
      command: op.command,
      summary: op.summary,
      method: op.method,
      path: op.path,
      params: {},
      body: { purpose: 'Rota helpers', groupIds: [gid.rota], maxUses: 1, days: 7 },
      stagedBy: null,
    },
    actor: { userId },
  });
  if (!res.ok) throw new Error(`stage refused: ${res.reason}`);
  return res.staged;
}

/**
 * Run the entry as `who` (session), then open the page the redirect names as `viewer`.
 * @param {string} userId @param {{ cookie: string, csrf: string }} as @param {any} entry
 */
async function runAs(userId, as, entry) {
  const body = new URLSearchParams({ csrf: as.csrf, select: `${entry.id}:${entryHash(entry)}` });
  const posted = await fetch(`${t.issuer}/account/changes/run`, {
    method: 'POST',
    headers: { cookie: as.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'manual',
  });
  expect(posted.status).toBe(303);
  const location = posted.headers.get('location') ?? '';
  const page = await fetch(new URL(location, t.issuer), {
    headers: { cookie: as.cookie },
    redirect: 'manual',
  });
  return {
    status: page.status,
    cacheControl: page.headers.get('cache-control') ?? '',
    location,
    text: await page.text(),
  };
}

const countFor = async (/** @type {string} */ id) =>
  Number(
    (await t.pool.query('SELECT count(*)::int AS n FROM invitations WHERE inviter_id = $1', [id]))
      .rows[0].n,
  );

const LINK = /\/invite\/([A-Za-z0-9_-]{43})/;

describe('a staged invitation, run on the Changes page', () => {
  it('without a fresh proof: refused, the entry stays, no invitation, no link', async () => {
    const entry = await stage(leaderId);
    const page = await runAs(leaderId, session(leaderId, false), entry);
    expect(page.text).toContain('A fresh sign-in is needed');
    expect(LINK.test(page.text)).toBe(false);
    expect(await countFor(leaderId)).toBe(0);
    const list = await t.pool.query('SELECT commit_list FROM mcp_state WHERE user_id = $1', [
      leaderId,
    ]);
    expect(list.rows[0].commit_list.map((/** @type {any} */ i) => i.id)).toContain(entry.id);
  });

  it("another person's fresh proof in the same browser does not count", async () => {
    const entry = await stage(leaderId);
    const mine = session(leaderId, false);
    const theirs = seal(t.config.keyEncryptionSecret, 'account-fresh', {
      userId: otherLeaderId,
      exp: Date.now() + 600_000,
    });
    const as = { csrf: mine.csrf, cookie: `${mine.cookie}; ${COOKIE_FRESH}=${theirs}` };
    const page = await runAs(leaderId, as, entry);
    expect(page.text).toContain('A fresh sign-in is needed');
    expect(await countFor(leaderId)).toBe(0);
  });

  it('with its own fresh proof: one invitation, the link on the page, no-store, the list empty', async () => {
    const entry = await stage(leaderId);
    const page = await runAs(leaderId, session(leaderId, true), entry);
    expect(page.status).toBe(200);
    expect(page.cacheControl).toContain('no-store');
    expect(page.location).not.toMatch(LINK);
    const token = LINK.exec(page.text)?.[1];
    expect(token, 'the link is on the page').toBeTruthy();
    expect(await countFor(leaderId)).toBe(1);
    const list = await t.pool.query('SELECT commit_list FROM mcp_state WHERE user_id = $1', [
      leaderId,
    ]);
    expect(list.rows[0].commit_list.map((/** @type {any} */ i) => i.id)).not.toContain(entry.id);
  });

  it('an admin without the leader group is refused, with no invitation', async () => {
    const entry = await stage(adminOnlyId);
    const page = await runAs(adminOnlyId, session(adminOnlyId, true), entry);
    expect(page.text).toContain('You may not invite people');
    expect(LINK.test(page.text)).toBe(false);
    expect(await countFor(adminOnlyId)).toBe(0);
  });

  it('another account that opens the same run address does not see the link', async () => {
    const entry = await stage(leaderId);
    const shown = await runAs(leaderId, session(leaderId, true), entry);
    expect(LINK.test(shown.text)).toBe(true);
    const other = await fetch(new URL(shown.location, t.issuer), {
      headers: { cookie: session(otherLeaderId, false).cookie },
      redirect: 'manual',
    });
    expect(LINK.test(await other.text())).toBe(false);
  });
});
