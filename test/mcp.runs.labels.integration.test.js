import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { createApiClient } from '../src/client/http.js';
import { clientOperations } from '../src/client/operations.js';
import { entryHash } from '../src/mcp/entries.js';
import {
  clearDbMcpCommitList,
  executeDbMcpCommitList,
  getDbMcpState,
  setDbMcpLock,
  stageDbMcpAction,
} from '../src/mcp/dbState.js';
import { runDbMcpSelection } from '../src/mcp/commitRun.js';
import { addMcpPseudonym, ensureMcpIdentitySubject } from '../src/mcp/identity.js';
import { startAdmin } from './helpers/admin.js';

// A run holds the owner's mcp_state row and calls the API over another connection. A deleteUser
// staged by a pseudo: label cascades to the label rows; a run that locked them would wait for itself.

const spec = loadSpec();
const opsById = new Map(clientOperations(spec).map((o) => [o.operationId, o]));
const SCOPE = { authKind: /** @type {const} */ ('oauth'), authClientKey: 'labels-it-client' };
const LABEL = 'Operator 1';

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {(op: any, args: any) => Promise<any>} */
let realCall;

/** Fail instead of hanging when a database wait never ends. */
/** @template T @param {Promise<T>} promise @param {number} ms @returns {Promise<T>} */
function within(promise, ms) {
  let timer = /** @type {any} */ (null);
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/**
 * Create a person with an owner label, and stage a deleteUser of that person by the label.
 * @param {string} email
 */
async function stagedDeleteByLabel(email) {
  const created = await t.api('POST', '/users', { body: { email, display_name: 'Label Person' } });
  expect(created.status).toBeLessThan(300);
  const userId = created.body.id;
  const scope = { ownerUserId: t.adminId, ...SCOPE };
  const subject = await ensureMcpIdentitySubject(t.pool, scope, userId);
  await addMcpPseudonym(t.pool, {
    ownerUserId: t.adminId,
    subjectId: subject.id,
    pseudonym: LABEL,
  });
  const op = /** @type {any} */ (opsById.get('deleteUser'));
  const res = await stageDbMcpAction(t.pool, {
    userId: t.adminId,
    action: {
      operationId: 'deleteUser',
      command: op.command,
      summary: op.summary,
      method: op.method,
      path: op.path,
      params: { userId },
      body: undefined,
      stagedBy: null,
      identity: {
        session: null,
        params: { userId: `pseudo:${LABEL}` },
        body: undefined,
        labels: { [`pseudo:${LABEL}`]: subject.id },
      },
    },
  });
  if (!res.ok) throw new Error(`stage refused: ${res.reason}`);
  return { userId, subjectId: subject.id, entry: res.staged };
}

/** @param {string} userId @param {string} subjectId */
async function expectGone(userId, subjectId) {
  expect((await t.pool.query('SELECT 1 FROM users WHERE id = $1', [userId])).rowCount).toBe(0);
  expect(
    (await t.pool.query('SELECT 1 FROM mcp_identity_subjects WHERE id = $1', [subjectId])).rowCount,
  ).toBe(0);
  expect(
    (
      await t.pool.query(
        'SELECT 1 FROM mcp_pseudonyms WHERE owner_user_id = $1 AND pseudonym = $2',
        [t.adminId, LABEL],
      )
    ).rowCount,
  ).toBe(0);
}

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_runs_labels_it', env: { MCP_ENABLED: 'true' } });
  realCall = (op, args) => createApiClient({ url: t.issuer, token: t.token }).call(op, args);
});

afterAll(async () => {
  await t.close();
});

describe('a run that deletes a person named by a pseudo: label', () => {
  it('runSelection: the delete runs (no lock wait on the label rows) and the label is gone', async () => {
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
    await clearDbMcpCommitList(t.pool, { userId: t.adminId });
    const { userId, subjectId, entry } = await stagedDeleteByLabel('labels.run@example.org');

    const result = await within(
      runDbMcpSelection(t.pool, {
        userId: t.adminId,
        actorUserId: t.adminId,
        spec,
        callApi: realCall,
        opsById,
        selections: [{ id: entry.id, hash: entryHash(entry) }],
      }),
      4000,
    );
    expect(result.status).toBe('ran');
    expect(result.executed.map((/** @type {any} */ e) => e.id)).toEqual([entry.id]);
    await expectGone(userId, subjectId);
    expect((await getDbMcpState(t.pool, t.adminId)).commitList).toEqual([]);
  });

  it('executeCommitList: the delete runs and the label is gone', async () => {
    await clearDbMcpCommitList(t.pool, { userId: t.adminId });
    const { userId, subjectId, entry } = await stagedDeleteByLabel('labels.exec@example.org');
    await setDbMcpLock(t.pool, { userId: t.adminId, locked: true });

    const exec = await within(
      executeDbMcpCommitList(t.pool, { userId: t.adminId, callApi: realCall, opsById }),
      4000,
    );
    expect(exec.ok).toBe(true);
    expect(exec.executed.map((/** @type {any} */ e) => e.id)).toEqual([entry.id]);
    await expectGone(userId, subjectId);
  });
});
