import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { clientOperations } from '../src/client/operations.js';
import { selectionValue } from '../src/mcp/entries.js';
import { clearDbMcpCommitList, getDbMcpState, setDbMcpLock } from '../src/mcp/dbState.js';
import { runDbMcpSelection } from '../src/mcp/commitRun.js';
import {
  addMcpPseudonym,
  createMcpIdentityRefForSubject,
  deleteMcpPseudonym,
  ensureMcpIdentitySubjectForOwner,
  listPseudonyms,
  moveMcpPseudonym,
  setMcpIdentityMode,
  updateMcpPseudonymForms,
} from '../src/mcp/identity.js';
import { startAdmin } from './helpers/admin.js';
import { internalCall } from './helpers/internalCall.js';

// Labels are roles (docs/mcp-unlinkable-identities.md): move, spoken forms, delete, the busy answer
// while a run holds the owner's state row, the refusals, and the hosted endpoint after a move.

const spec = loadSpec();
const opsById = new Map(clientOperations(spec).map((o) => [o.operationId, o]));

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {string} */
let tokenId;
/** @type {{ ownerUserId: string, authKind: 'admin_token', authClientKey: string }} */
let scope;
/** @type {string} */
let agentId;
/** @type {Record<string, string>} */
const users = {};
/** @type {Record<string, string>} */
const subjects = {};

const LABEL = 'Operator 1';
const FORMS = ['operator one', 'op 1'];

/**
 * A JSON-RPC request to the hosted endpoint.
 * @param {unknown} body
 * @param {{ session?: string | null }} [opts]
 */
async function post(body, { session = null } = {}) {
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${t.token}`,
  };
  if (session) headers['mcp-session-id'] = session;
  const res = await fetch(`${t.issuer}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: /** @type {any} */ (await res.json()) };
}

let rpcId = 0;

/** @returns {Promise<string | null>} */
async function initialize() {
  const res = await post({
    jsonrpc: '2.0',
    id: ++rpcId,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'labels-it', version: '0.0.0' },
    },
  });
  return res.headers.get('mcp-session-id');
}

/**
 * One tool call, as the client sees it.
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {string} session
 */
async function call(name, args, session) {
  const res = await post(
    { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } },
    { session },
  );
  if (res.body.error) throw new Error(JSON.stringify(res.body.error));
  return /** @type {any} */ (res.body.result);
}

/** @param {any} result */
const textOf = (result) => result.content.map((/** @type {any} */ c) => c.text).join('\n');

/** @param {string} email @param {string} name */
async function makePerson(email, name) {
  const res = await t.api('POST', '/users', { body: { email, display_name: name } });
  expect(res.status).toBe(201);
  return res.body.id;
}

/** The owner's label row by its text. @param {string} pseudonym */
async function labelRow(pseudonym) {
  const { rows } = await t.pool.query(
    `SELECT p.id, p.spoken_forms, s.tunnus_user_id
       FROM mcp_pseudonyms p
       JOIN mcp_identity_subjects s ON s.id = p.subject_id AND s.owner_user_id = p.owner_user_id
      WHERE p.owner_user_id = $1 AND p.pseudonym = $2`,
    [t.adminId, pseudonym],
  );
  return rows[0] ?? null;
}

/** @param {string} pseudonym */
async function labelId(pseudonym) {
  return (await labelRow(pseudonym)).id;
}

/** Clear the commit list and the lock, so each case starts from the same state. */
async function resetList() {
  await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
  await clearDbMcpCommitList(t.pool, { userId: t.adminId });
}

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_labels_move_it', env: { MCP_ENABLED: 'true' } });
  tokenId = /** @type {string} */ (
    (await t.pool.query('SELECT id FROM admin_tokens WHERE user_id = $1', [t.adminId])).rows[0].id
  );
  scope = { ownerUserId: t.adminId, authKind: 'admin_token', authClientKey: tokenId };

  users.anna = await makePerson('anna.berg@example.org', 'Anna Berg');
  users.mikko = await makePerson('mikko.laine@example.org', 'Mikko Laine');
  users.sara = await makePerson('sara.holm@example.org', 'Sara Holm');
  users.lena = await makePerson('lena.aho@example.org', 'Lena Aho');
  users.disabled = await makePerson('old.user@example.org', 'Old User');
  await t.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [users.disabled]);

  // An agent as the agents feature makes it: a placeholder address, owned by the person.
  const agent = await t.pool.query(
    `INSERT INTO users (email, display_name, account_type, owner_user_id, status)
     VALUES ('agent-labels@agents.invalid', 'Helper agent', 'agent', $1, 'active') RETURNING id`,
    [t.adminId],
  );
  agentId = agent.rows[0].id;

  for (const key of ['anna', 'mikko', 'sara', 'lena', 'disabled']) {
    const subject = await ensureMcpIdentitySubjectForOwner(t.pool, {
      ownerUserId: t.adminId,
      userId: users[key],
    });
    subjects[key] = subject.id;
  }
  await t.pool.query('UPDATE mcp_identity_subjects SET notes = $2 WHERE id = $1', [
    subjects.anna,
    'Anna note text',
  ]);
  await addMcpPseudonym(t.pool, {
    ownerUserId: t.adminId,
    subjectId: subjects.anna,
    pseudonym: LABEL,
    spokenForms: FORMS,
  });
  await addMcpPseudonym(t.pool, {
    ownerUserId: t.adminId,
    subjectId: subjects.anna,
    pseudonym: 'Sound desk',
  });
  // A reference of Anna, made by hand: it must stay with her when the label moves.
  await createMcpIdentityRefForSubject(t.pool, {
    ownerUserId: t.adminId,
    authKind: 'admin_token',
    authClientKey: tokenId,
    subjectId: subjects.anna,
  });
});

afterAll(async () => {
  await setMcpIdentityMode(t.pool, scope, 'open');
  await t.close();
});

describe('moving a label to another person', () => {
  it('gives the label and its spoken forms a new row on the new person, and nothing else moves', async () => {
    const before = await labelRow(LABEL);
    const outcome = await moveMcpPseudonym(t.pool, {
      ownerUserId: t.adminId,
      pseudonymId: before.id,
      userId: users.mikko,
      ip: '127.0.0.1',
    });
    expect(outcome).toMatchObject({ ok: true });
    const after = await labelRow(LABEL);
    expect(after.id).not.toBe(before.id);
    expect(after.id).toBe(/** @type {any} */ (outcome).pseudonymId);
    expect(after.tunnus_user_id).toBe(users.mikko);
    expect([...after.spoken_forms]).toEqual(FORMS);
    expect(
      (await t.pool.query('SELECT 1 FROM mcp_pseudonyms WHERE id = $1', [before.id])).rowCount,
    ).toBe(0);

    // The old person keeps the subject, its notes, its reference and the other label.
    const anna = await t.pool.query('SELECT notes FROM mcp_identity_subjects WHERE id = $1', [
      subjects.anna,
    ]);
    expect(anna.rows[0].notes).toBe('Anna note text');
    expect(
      (await t.pool.query('SELECT 1 FROM mcp_identity_refs WHERE subject_id = $1', [subjects.anna]))
        .rowCount,
    ).toBe(1);
    expect((await labelRow('Sound desk')).tunnus_user_id).toBe(users.anna);
  });

  it('writes one audit event without the label or the old person', async () => {
    const { rows } = await t.pool.query(
      `SELECT actor_user_id, target_type, target_id, details FROM audit_events
        WHERE action = 'mcp.pseudonym_moved' ORDER BY at DESC LIMIT 1`,
    );
    expect(rows[0].actor_user_id).toBe(t.adminId);
    expect(rows[0].target_type).toBe('user');
    expect(rows[0].target_id).toBe(users.mikko);
    expect(Object.keys(rows[0].details)).toEqual(['pseudonym_id']);
    expect(rows[0].details.pseudonym_id).toBe((await labelRow(LABEL)).id);
    expect(JSON.stringify(rows[0])).not.toContain(LABEL);
    expect(JSON.stringify(rows[0])).not.toContain(users.anna);
  });

  it('makes a subject for a person who has none', async () => {
    const id = await labelId('Sound desk');
    const outcome = await moveMcpPseudonym(t.pool, {
      ownerUserId: t.adminId,
      pseudonymId: id,
      userId: users.lena,
    });
    expect(outcome).toMatchObject({ ok: true });
    expect((await labelRow('Sound desk')).tunnus_user_id).toBe(users.lena);
    // Move it back for the later cases.
    await moveMcpPseudonym(t.pool, {
      ownerUserId: t.adminId,
      pseudonymId: await labelId('Sound desk'),
      userId: users.anna,
    });
  });

  it('refuses the owner, an agent, a disabled person, the same person and a label of another owner', async () => {
    const id = await labelId(LABEL);
    await expect(
      moveMcpPseudonym(t.pool, { ownerUserId: t.adminId, pseudonymId: id, userId: t.adminId }),
    ).rejects.toThrow('You are always self');
    await expect(
      moveMcpPseudonym(t.pool, { ownerUserId: t.adminId, pseudonymId: id, userId: agentId }),
    ).rejects.toThrow('An agent account cannot be linked to an identity');
    await expect(
      moveMcpPseudonym(t.pool, { ownerUserId: t.adminId, pseudonymId: id, userId: users.disabled }),
    ).rejects.toThrow('not an active account');
    await expect(
      moveMcpPseudonym(t.pool, { ownerUserId: t.adminId, pseudonymId: id, userId: users.mikko }),
    ).rejects.toThrow('already belongs to this person');
    await expect(
      moveMcpPseudonym(t.pool, { ownerUserId: t.adminId, pseudonymId: id }),
    ).rejects.toThrow('Select a person');

    // Another owner's label: an owner that is a person of its own, with a label on Sara.
    const other = await t.pool.query(
      "INSERT INTO users (email, display_name) VALUES ('other.owner@example.org', 'Other Owner') RETURNING id",
    );
    const otherSubject = await ensureMcpIdentitySubjectForOwner(t.pool, {
      ownerUserId: other.rows[0].id,
      userId: users.sara,
    });
    const foreign = await addMcpPseudonym(t.pool, {
      ownerUserId: other.rows[0].id,
      subjectId: otherSubject.id,
      pseudonym: 'Foreign role',
    });
    await expect(
      moveMcpPseudonym(t.pool, {
        ownerUserId: t.adminId,
        pseudonymId: foreign.id,
        userId: users.mikko,
      }),
    ).rejects.toThrow('Pseudonym not found');
    expect((await labelRow(LABEL)).tunnus_user_id).toBe(users.mikko);
  });

  it('a label of the owner cannot be added to the owner, and a refused move changes nothing', async () => {
    const ownSubject = await ensureMcpIdentitySubjectForOwner(t.pool, {
      ownerUserId: t.adminId,
      userId: t.adminId,
    });
    await expect(
      addMcpPseudonym(t.pool, {
        ownerUserId: t.adminId,
        subjectId: ownSubject.id,
        pseudonym: 'Myself',
      }),
    ).rejects.toThrow('You are always self');
    expect(await labelRow('Myself')).toBeNull();
  });
});

describe('spoken forms and deletion', () => {
  it('edits the spoken forms, cleaned like a label, and listPseudonyms shows them', async () => {
    const id = await labelId(LABEL);
    const saved = await updateMcpPseudonymForms(t.pool, {
      ownerUserId: t.adminId,
      pseudonymId: id,
      spokenForms: ['Op 1', 'op 1', '  operator   one ', 'op one'],
    });
    expect([...saved.spoken_forms]).toEqual(['Op 1', 'operator one', 'op one']);
    const listed = await listPseudonyms(t.pool, t.adminId);
    const item = listed.find((x) => x.label === LABEL);
    expect(item).toMatchObject({
      value: `pseudo:${LABEL}`,
      spoken_forms: ['Op 1', 'operator one', 'op one'],
    });
  });

  it('refuses more than ten forms, an address or a control character', async () => {
    const id = await labelId(LABEL);
    await expect(
      updateMcpPseudonymForms(t.pool, {
        ownerUserId: t.adminId,
        pseudonymId: id,
        spokenForms: Array.from({ length: 11 }, (_, i) => `form ${i}`),
      }),
    ).rejects.toThrow('At most 10 spoken forms');
    await expect(
      updateMcpPseudonymForms(t.pool, {
        ownerUserId: t.adminId,
        pseudonymId: id,
        spokenForms: ['anna.berg@example.org'],
      }),
    ).rejects.toThrow('e-mail address');
    await expect(
      updateMcpPseudonymForms(t.pool, {
        ownerUserId: t.adminId,
        pseudonymId: id,
        spokenForms: ['a\tb'],
      }),
    ).rejects.toThrow('control characters');
  });

  it('delete waits for a run: while the owner row is locked it answers busy and keeps the label', async () => {
    const id = await labelId('Sound desk');
    const holder = await t.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT user_id FROM mcp_state WHERE user_id = $1 FOR UPDATE', [
        t.adminId,
      ]);
      const busy = await deleteMcpPseudonym(t.pool, {
        ownerUserId: t.adminId,
        pseudonymId: id,
        waitMs: 200,
      });
      expect(busy).toEqual({ ok: false, busy: true });
      const move = await moveMcpPseudonym(t.pool, {
        ownerUserId: t.adminId,
        pseudonymId: id,
        userId: users.sara,
        waitMs: 200,
      });
      expect(move).toEqual({ ok: false, busy: true });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect((await labelRow('Sound desk')).tunnus_user_id).toBe(users.anna);
    expect(await deleteMcpPseudonym(t.pool, { ownerUserId: t.adminId, pseudonymId: id })).toEqual({
      ok: true,
      deleted: true,
    });
    expect(await labelRow('Sound desk')).toBeNull();
    expect(await deleteMcpPseudonym(t.pool, { ownerUserId: t.adminId, pseudonymId: id })).toEqual({
      ok: true,
      deleted: false,
    });
  });
});

describe('after a move, over the hosted endpoint', () => {
  beforeAll(async () => {
    await setMcpIdentityMode(t.pool, scope, 'pseudo_ref');
  });

  it('getUser by the label answers about the new person, and an entry staged before the move does not run', async () => {
    await resetList();
    // The label is on Mikko since the first move.
    expect((await labelRow(LABEL)).tunnus_user_id).toBe(users.mikko);
    const session = await initialize();
    expect(session).toBeTruthy();

    const user = await call(
      'getUser',
      { userId: `pseudo:${LABEL}` },
      /** @type {string} */ (session),
    );
    expect(user.isError, textOf(user)).toBeFalsy();
    expect(textOf(user)).not.toContain('anna.berg@example.org');
    expect(textOf(user)).not.toContain('Anna Berg');
    const lookups = await t.pool.query(
      `SELECT target_id FROM audit_events WHERE action = 'mcp.pseudonym_lookup'
        AND actor_user_id = $1 ORDER BY at DESC LIMIT 1`,
      [t.adminId],
    );
    expect(lookups.rows[0].target_id).toBe(users.mikko);

    const staged = await call(
      'updateUser',
      { userId: `pseudo:${LABEL}`, body: { title: 'Before move' } },
      /** @type {string} */ (session),
    );
    expect(staged.isError, textOf(staged)).toBeFalsy();
    await moveMcpPseudonym(t.pool, {
      ownerUserId: t.adminId,
      pseudonymId: await labelId(LABEL),
      userId: users.sara,
    });
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: true });
    const state = await getDbMcpState(t.pool, t.adminId);
    const item = state.commitList[0];
    const run = await runDbMcpSelection(t.pool, {
      userId: t.adminId,
      selections: [{ id: item.id, hash: selectionValue(item).split(':')[1] }],
      spec,
      callApi: internalCall(t),
      opsById,
      actorUserId: t.adminId,
    });
    expect(run.status).toBe('checks');
    expect(JSON.stringify(run.checks)).toContain('check_label_moved');
    const mikko = await t.pool.query('SELECT title FROM users WHERE id = $1', [users.mikko]);
    expect(mikko.rows[0].title).not.toBe('Before move');
    await resetList();
  });
});
