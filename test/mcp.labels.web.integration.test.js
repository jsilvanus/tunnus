import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMcpPseudonym,
  ensureMcpIdentitySubjectForOwner,
  listPseudonyms,
} from '../src/mcp/identity.js';
import { csrfToken } from '../src/web/sealed.js';
import { seal } from '../src/web/sealed.js';
import { startAdmin } from './helpers/admin.js';

// The pseudonyms page routes (src/web/account.js): move, spoken forms, delete, the busy notice and
// the refusal of the owner in the bulk reference creator.

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
const SID = 'labels-web-sid';
/** @type {string} */
let csrf;
/** @type {string} */
let cookie;
/** @type {string} */
let tokenId;
/** @type {Record<string, string>} */
const users = {};
/** @type {Record<string, string>} */
const subjects = {};

/**
 * A form post to a page route, without following the redirect.
 * @param {string} path
 * @param {Record<string, string>} fields
 */
async function post(path, fields) {
  const body = new URLSearchParams({ csrf, ...fields });
  return fetch(`${t.issuer}${path}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'manual',
  });
}

/** @param {Response} res */
function noticeOf(res) {
  const location = res.headers.get('location') ?? '';
  const url = new URL(location, t.issuer);
  return url.searchParams.get('notice') ?? url.searchParams.get('error') ?? '';
}

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_labels_web_it', env: { MCP_ENABLED: 'true' } });
  csrf = csrfToken(t.config.keyEncryptionSecret, SID);
  cookie = `tunnus_account=${seal(t.config.keyEncryptionSecret, 'account-session', {
    userId: t.adminId,
    sid: SID,
    exp: Date.now() + 60 * 60 * 1000,
  })}`;
  tokenId = /** @type {string} */ (
    (await t.pool.query('SELECT id FROM admin_tokens WHERE user_id = $1', [t.adminId])).rows[0].id
  );
  for (const [key, email, name] of [
    ['anna', 'anna.berg@example.org', 'Anna Berg'],
    ['mikko', 'mikko.laine@example.org', 'Mikko Laine'],
  ]) {
    const res = await t.api('POST', '/users', { body: { email, display_name: name } });
    expect(res.status).toBe(201);
    users[key] = res.body.id;
    subjects[key] = (
      await ensureMcpIdentitySubjectForOwner(t.pool, { ownerUserId: t.adminId, userId: users[key] })
    ).id;
  }
  await addMcpPseudonym(t.pool, {
    ownerUserId: t.adminId,
    subjectId: subjects.anna,
    pseudonym: 'Operator 1',
    spokenForms: ['operator one', 'op 1'],
  });
});

afterAll(async () => {
  await t.close();
});

describe('pseudonyms page routes', () => {
  it('moves a label to a person, with the notice, and the label then belongs to that person', async () => {
    const { rows } = await t.pool.query(
      "SELECT id FROM mcp_pseudonyms WHERE owner_user_id = $1 AND pseudonym = 'Operator 1'",
      [t.adminId],
    );
    const res = await post('/account/mcp-identities/pseudonyms/move', {
      pseudonymId: rows[0].id,
      userId: users.mikko,
    });
    expect(res.status).toBe(302);
    expect(noticeOf(res)).toContain('Label moved');
    const after = await listPseudonyms(t.pool, t.adminId);
    expect(after.find((x) => x.label === 'Operator 1')?.spoken_forms).toEqual([
      'operator one',
      'op 1',
    ]);
    const owner = await t.pool.query(
      `SELECT s.tunnus_user_id FROM mcp_pseudonyms p
         JOIN mcp_identity_subjects s ON s.id = p.subject_id
        WHERE p.owner_user_id = $1 AND p.pseudonym = 'Operator 1'`,
      [t.adminId],
    );
    expect(owner.rows[0].tunnus_user_id).toBe(users.mikko);
  });

  it('refuses a move to the owner with a clear message', async () => {
    const { rows } = await t.pool.query(
      "SELECT id FROM mcp_pseudonyms WHERE owner_user_id = $1 AND pseudonym = 'Operator 1'",
      [t.adminId],
    );
    const res = await post('/account/mcp-identities/pseudonyms/move', {
      pseudonymId: rows[0].id,
      userId: t.adminId,
    });
    expect(noticeOf(res)).toContain('You are always self');
    expect(res.headers.get('location')).toContain('error=');
  });

  it('saves spoken forms from the comma separated field', async () => {
    const { rows } = await t.pool.query(
      "SELECT id FROM mcp_pseudonyms WHERE owner_user_id = $1 AND pseudonym = 'Operator 1'",
      [t.adminId],
    );
    const res = await post('/account/mcp-identities/pseudonyms/forms', {
      pseudonymId: rows[0].id,
      spokenForms: 'Operator one,  op 1, , operator ONE',
    });
    expect(noticeOf(res)).toBe('Spoken forms saved.');
    const listed = await listPseudonyms(t.pool, t.adminId);
    expect(listed.find((x) => x.label === 'Operator 1')?.spoken_forms).toEqual([
      'Operator one',
      'op 1',
    ]);
  });

  it('adds a label with spoken forms and ignores the old preferred box', async () => {
    const res = await post('/account/mcp-identities/pseudonyms', {
      subjectId: subjects.mikko,
      pseudonym: 'Sound desk',
      spokenForms: 'sound, desk',
      preferred: 'true',
    });
    expect(noticeOf(res)).toBe('Label added.');
    const listed = await listPseudonyms(t.pool, t.adminId);
    expect(listed.find((x) => x.label === 'Sound desk')?.spoken_forms).toEqual(['sound', 'desk']);
  });

  it("refuses a label on the owner's own subject with the message", async () => {
    const own = await ensureMcpIdentitySubjectForOwner(t.pool, {
      ownerUserId: t.adminId,
      userId: t.adminId,
    });
    const res = await post('/account/mcp-identities/pseudonyms', {
      subjectId: own.id,
      pseudonym: 'Myself',
    });
    expect(noticeOf(res)).toContain('You are always self');
  });

  it('deletes a label', async () => {
    const { rows } = await t.pool.query(
      "SELECT id FROM mcp_pseudonyms WHERE owner_user_id = $1 AND pseudonym = 'Sound desk'",
      [t.adminId],
    );
    const res = await post('/account/mcp-identities/pseudonyms/delete', {
      pseudonymId: rows[0].id,
    });
    expect(noticeOf(res)).toBe('Label deleted.');
    expect(
      (await t.pool.query('SELECT 1 FROM mcp_pseudonyms WHERE id = $1', [rows[0].id])).rowCount,
    ).toBe(0);
  });

  it('the bulk reference creator refuses the owner with a clear message', async () => {
    const owner = await t.pool.query('SELECT email FROM users WHERE id = $1', [t.adminId]);
    const res = await fetch(`${t.issuer}/account/mcp-identities/refs/bulk`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        csrf,
        credential: `admin_token|${tokenId}`,
        inputs: [owner.rows[0].email],
      }),
    });
    expect(res.status).toBe(400);
    const body = /** @type {any} */ (await res.json());
    expect(body.error).toContain('You are always self');
  });

  it('the page shows the owner as self and the reminder', async () => {
    await ensureMcpIdentitySubjectForOwner(t.pool, { ownerUserId: t.adminId, userId: t.adminId });
    const res = await fetch(`${t.issuer}/account/mcp-identities`, {
      headers: { cookie },
      redirect: 'manual',
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('You (self)');
    expect(html).toContain('Labels are roles, not people.');
    expect(html).not.toContain('Preferred');
  });
});
