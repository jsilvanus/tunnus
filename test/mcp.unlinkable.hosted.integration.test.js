import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSpec } from '../src/admin/spec.js';
import { clientOperations } from '../src/client/operations.js';
import { selectionValue } from '../src/mcp/entries.js';
import {
  clearDbMcpCommitList,
  executeDbMcpCommitList,
  getDbMcpState,
  setDbMcpLock,
} from '../src/mcp/dbState.js';
import { runDbMcpSelection } from '../src/mcp/commitRun.js';
import {
  addMcpPseudonym,
  createMcpIdentityRefForSubject,
  createMcpIdentitySubject,
  ensureMcpIdentitySubjectForOwner,
  hashIdentitySession,
  setMcpIdentityMode,
} from '../src/mcp/identity.js';
import { mcpTools } from '../src/mcp/server.js';
import { startAdmin } from './helpers/admin.js';
import { internalCall } from './helpers/internalCall.js';

// The hosted /mcp endpoint in the restricted identity modes, over real HTTP
// (docs/mcp-unlinkable-identities.md). Sections of the plan are noted in the test names.

const spec = loadSpec();
const opsById = new Map(clientOperations(spec).map((o) => [o.operationId, o]));

/** Recognisable people: none of this may appear in any restricted answer. */
const PEOPLE = [
  {
    key: 'anna',
    name: 'Anna Berg',
    email: 'anna.berg@example.org',
    phone: '+358 40 111 2233',
    title: 'Coordinator Anna',
    note: 'Anna note text',
  },
  {
    key: 'kayttaja',
    name: 'Käyttäjä Kaisa',
    email: 'kaisa.kayttaja@example.org',
    phone: '+358 40 222 3344',
    title: 'Sound Kaisa',
    note: 'Kaisa note text',
  },
  {
    key: 'matti',
    name: 'Matti Virtanen',
    email: 'matti.virtanen@example.org',
    phone: '+358 40 333 4455',
    title: 'Coordinator Matti',
    note: 'Matti note text',
  },
  {
    key: 'liisa',
    name: 'Liisa Korpi',
    email: 'liisa.korpi@example.org',
    phone: '+358 40 444 5566',
    title: 'Volunteer Liisa',
    note: 'Liisa note text',
  },
  {
    key: 'pekka',
    name: 'Pekka Saari',
    email: 'pekka.saari@example.org',
    phone: '+358 40 555 6677',
    title: 'Treasurer Pekka',
    note: 'Pekka note text',
  },
  {
    key: 'sofia',
    name: 'Sofia Lind',
    email: 'sofia.lind@example.org',
    phone: '+358 40 666 7788',
    title: 'Sound Sofia',
    note: 'Sofia note text',
  },
  {
    key: 'juho',
    name: 'Juho Mäkelä',
    email: 'juho.makela@example.org',
    phone: '+358 40 777 8899',
    title: 'Volunteer Juho',
    note: 'Juho note text',
  },
  {
    key: 'eero',
    name: 'Eero Salo',
    email: 'eero.salo@example.org',
    phone: '+358 40 888 9900',
    title: 'Coordinator Eero',
    note: 'Eero note text',
  },
];
const ADMIN_EMAIL_PATTERN = /@/;

/** The labels the owner gave (a label with spaces, one with non-ASCII letters). */
const LABELS = {
  anna: 'Operator 1',
  kayttaja: 'Käyttäjä 2',
  matti: 'Operator 3',
  liisa: 'Operator 5',
};

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {string} */
let tokenId;
/** @type {{ ownerUserId: string, authKind: 'admin_token', authClientKey: string }} */
let scope;
/** @type {Record<string, string>} user id by person key */
const ids = {};
/** @type {Record<string, string>} subject id by person key */
const subjects = {};

/**
 * A JSON-RPC request to the hosted endpoint.
 * @param {unknown} body
 * @param {{ session?: string | null, token?: string | null }} [opts]
 */
async function post(body, { session = null, token = t.token } = {}) {
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (session) headers['mcp-session-id'] = session;
  const res = await fetch(`${t.issuer}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: /** @type {any} */ (await res.json()) };
}

let rpcId = 0;

/**
 * `initialize`: the new session id the endpoint answers with.
 * @param {{ token?: string | null }} [opts]
 */
async function initialize(opts = {}) {
  const res = await post(
    {
      jsonrpc: '2.0',
      id: ++rpcId,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'hosted-it', version: '0.0.0' },
      },
    },
    { token: opts.token === undefined ? t.token : opts.token },
  );
  return /** @type {string | null} */ (res.headers.get('mcp-session-id'));
}

/**
 * One tool call. Errors of the tool come back as `isError` results, as the client sees them.
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @param {{ session?: string | null, token?: string | null }} [opts]
 */
async function call(name, args = {}, opts = {}) {
  const res = await post(
    { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } },
    opts,
  );
  if (res.body.error) throw new Error(JSON.stringify(res.body.error));
  return /** @type {any} */ (res.body.result);
}

/** @param {any} result */
const textOf = (result) => result.content.map((/** @type {any} */ c) => c.text).join('\n');

/** @param {string} key */
const pseudoOf = (key) => `pseudo:${/** @type {Record<string, string>} */ (LABELS)[key]}`;

/** Clear the commit list and lock, so each case starts from the same state. */
async function resetList() {
  await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
  await clearDbMcpCommitList(t.pool, { userId: t.adminId });
  await t.pool.query('UPDATE mcp_state SET fixed_time_until = NULL WHERE user_id = $1', [
    t.adminId,
  ]);
}

/**
 * A manual reference of a person (it belongs to a session at its first use).
 * @param {string} key
 */
async function refFor(key) {
  const minted = await createMcpIdentityRefForSubject(t.pool, {
    ownerUserId: t.adminId,
    authKind: 'admin_token',
    authClientKey: tokenId,
    subjectId: subjects[key],
  });
  return `ref:${minted.handle}`;
}

/**
 * The people of a listing, read from the references of one session, in the order of the listing.
 * @param {string | null} session
 */
async function personOfRefs(session) {
  const { rows } = await t.pool.query(
    `SELECT r.handle, u.email FROM mcp_identity_refs r
       JOIN mcp_identity_sessions sess ON sess.id = r.session_id
       JOIN mcp_identity_subjects s ON s.id = r.subject_id
       JOIN users u ON u.id = s.tunnus_user_id
      WHERE sess.session_hash = $1 AND r.owner_user_id = $2`,
    [hashIdentitySession(/** @type {string} */ (session)), t.adminId],
  );
  return new Map(rows.map((/** @type {any} */ row) => [`ref:${row.handle}`, row.email]));
}

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_unlinkable_hosted_it', env: { MCP_ENABLED: 'true' } });
  tokenId = /** @type {string} */ (
    (await t.pool.query('SELECT id FROM admin_tokens WHERE user_id = $1', [t.adminId])).rows[0].id
  );
  scope = { ownerUserId: t.adminId, authKind: 'admin_token', authClientKey: tokenId };
  for (const p of PEOPLE) {
    const res = await t.api('POST', '/users', {
      body: { email: p.email, display_name: p.name, title: p.title, phone_number: p.phone },
    });
    expect(res.status).toBe(201);
    ids[p.key] = res.body.id;
    const subject = await ensureMcpIdentitySubjectForOwner(t.pool, {
      ownerUserId: t.adminId,
      userId: res.body.id,
    });
    subjects[p.key] = subject.id;
    await t.pool.query('UPDATE mcp_identity_subjects SET notes = $2 WHERE id = $1', [
      subject.id,
      p.note,
    ]);
  }
  for (const [key, label] of Object.entries(LABELS)) {
    await addMcpPseudonym(t.pool, {
      ownerUserId: t.adminId,
      subjectId: subjects[key],
      pseudonym: label,
    });
  }
  // A group with seven members, for paging.
  const group = await t.api('POST', '/groups', { body: { name: 'team' } });
  expect(group.status).toBe(201);
  for (const p of PEOPLE.slice(0, 7)) {
    const res = await t.api('PUT', `/groups/${group.body.id}/members/${ids[p.key]}`);
    expect(res.status).toBeLessThan(300);
  }
  // An empty group, for the grant checks.
  expect((await t.api('POST', '/groups', { body: { name: 'helpers' } })).status).toBe(201);
  // A person with no account, with a note, for createUser's reference.
  await createMcpIdentitySubject(t.pool, {
    ownerUserId: t.adminId,
    label: 'Unlinked Visitor',
    notes: 'Visitor note text',
  });
  // The people's own dates, as text: none of them may show in a restricted answer.
  const dated = await t.pool.query(
    'SELECT created_at, last_login_at FROM users WHERE id = ANY($1::uuid[])',
    [Object.values(ids)],
  );
  for (const row of dated.rows) {
    for (const value of [row.created_at, row.last_login_at]) {
      if (value instanceof Date) userDates.push(value.toISOString());
    }
  }
  expect(userDates.length).toBeGreaterThan(0);
});

afterAll(async () => {
  await t.close();
});

/** The exact creation and sign-in instants of the people (ISO text), filled in by beforeAll. */
/** @type {string[]} */
const userDates = [];

/** The people's names, e-mail addresses, phones, titles, notes, ids and dates: none may show. */
function forbiddenIn() {
  return [
    ...PEOPLE.flatMap((p) => [p.name, p.email, p.phone, p.title, p.note, ids[p.key]]),
    ...PEOPLE.map((p) => p.email.split('@')[0]),
    'Unlinked Visitor',
    'Visitor note text',
    t.adminId,
    ...userDates,
  ];
}

describe('restricted modes over the hosted endpoint', () => {
  describe.each(['pseudo_ref', 'ref_only'])('mode %s', (mode) => {
    beforeAll(async () => {
      await setMcpIdentityMode(t.pool, scope, /** @type {any} */ (mode));
    });
    afterAll(async () => {
      await setMcpIdentityMode(t.pool, scope, 'open');
      await resetList();
    });

    // 0. Paging of a restricted listing of members: every member once, for any page size.
    it('0. listGroupMembers pages give each of the seven members exactly once', async () => {
      const session = await initialize();
      for (const limit of [2, 3]) {
        const seen = [];
        let cursor;
        do {
          const page = await call(
            'listGroupMembers',
            { groupId: 'team', limit, ...(cursor ? { cursor } : {}) },
            { session },
          );
          expect(page.isError, textOf(page)).toBeFalsy();
          seen.push(...page.structuredContent.items.map((/** @type {any} */ i) => i.user_id));
          cursor = page.structuredContent.next_cursor ?? undefined;
        } while (cursor);
        expect(seen).toHaveLength(7);
        expect(new Set(seen).size).toBe(7);
        for (const id of seen) expect(id).toMatch(/^ref:/);
      }
    });

    // 1. Every read, every staged change, every error: no name, address, phone, title, note, id or date.
    it('1. answers of every GET tool, the commit list and errors leak no identity', async () => {
      const session = await initialize();
      expect(session).toBeTruthy();
      await resetList();
      const pseudo = mode === 'pseudo_ref';
      const ref = pseudo ? null : await refFor('matti');
      const userArg = pseudo ? pseudoOf('anna') : ref;
      /** @type {string[]} */
      const answers = [];

      // Staged changes of each kind, first by reference (or pseudonym), then the errors.
      /** @type {any[]} */
      const staged = [
        [
          'createUser',
          {
            body: {
              email: 'new.person@example.org',
              display_name: 'Fresh Person Name',
              title: 'Fresh Title',
              phone_number: '+358 40 999 0000',
            },
          },
        ],
        ['updateUser', { userId: userArg, body: { title: 'Changed Title' } }],
        ['grantMembership', { userId: userArg, groupId: 'team' }],
        ['revokeMembership', { userId: userArg, groupId: 'team' }],
        ['createGroup', { body: { name: 'staffers', members: [userArg] } }],
        ['deleteUser', { userId: userArg }],
        ['updateUser', { userId: 'ref:unknownhandle', body: { title: 'x' } }],
      ];
      for (const [name, args] of staged) {
        const res = await call(name, args, { session });
        answers.push(textOf(res));
      }

      const readTools = /** @type {any[]} */ (mcpTools(spec, mode)).filter(
        (tool) => tool.operation && tool.operation.method === 'get',
      );
      for (const tool of readTools) {
        /** @type {Record<string, string | null>} */
        const args = {};
        let skip = false;
        for (const p of [...tool.operation.pathParams, ...tool.operation.queryParams]) {
          if (p.name === 'userId') args.userId = userArg;
          else if (p.name === 'groupId') args.groupId = 'team';
          else if (p.required) skip = true;
        }
        if (skip) continue;
        answers.push(textOf(await call(tool.name, args, { session })));
      }
      answers.push(textOf(await call('getCommitList', {}, { session })));
      answers.push(textOf(await call('getUser', { userId: 'ref:' + 'Z'.repeat(43) }, { session })));
      answers.push(textOf(await call('getUser', { userId: 'pseudo:Nobody Here' }, { session })));

      expect(answers.length).toBeGreaterThan(10);
      for (const answer of answers) {
        for (const word of forbiddenIn()) expect(answer).not.toContain(word);
        expect(answer).not.toMatch(/@[a-z]/i);
      }
      // The people's dates: no user record carries one.
      const userAnswers = answers.filter((a) => /"(id|user_id)": "(ref:|pseudo:|self)/.test(a));
      for (const answer of userAnswers) expect(answer).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    });

    // 2. A person cannot be matched between listPseudonyms and listUsers.
    it('2. no label in a listing, no reference in listPseudonyms, a new order per listing', async () => {
      const session = await initialize();
      const pseudonyms = await call('listPseudonyms', {}, { session });
      const values = pseudonyms.structuredContent.items.map((/** @type {any} */ i) => i.value);
      if (mode === 'pseudo_ref') {
        expect(values).toContain(pseudoOf('anna'));
        for (const value of values) expect(value).toMatch(/^pseudo:/);
      } else {
        // ref_only has no labels: the list is empty.
        expect(values).toEqual([]);
      }

      const first = await call('listUsers', { limit: 100 }, { session });
      const second = await call('listUsers', { limit: 100 }, { session });
      const firstIds = first.structuredContent.items.map((/** @type {any} */ i) => i.id);
      const secondIds = second.structuredContent.items.map((/** @type {any} */ i) => i.id);
      for (const id of firstIds) expect(id).not.toMatch(/^pseudo:/);
      expect(firstIds.filter((/** @type {string} */ id) => id.startsWith('ref:')).length).toBe(
        PEOPLE.length,
      );
      // Two listings of one session are in different orders (a random seed per listing).
      expect(firstIds.join('|')).not.toBe(secondIds.join('|'));

      // The order is not the e-mail order: read the owner side of the references of this session.
      const people = await personOfRefs(session);
      const byEmail = PEOPLE.map((p) => p.email).sort();
      const shownEmails = firstIds
        .map((/** @type {string} */ id) => people.get(id))
        .filter((/** @type {string | undefined} */ e) => e !== undefined);
      expect(shownEmails).not.toEqual(byEmail);

      // Paging: every row once, the same listing across pages.
      const seen = [];
      let cursor;
      do {
        const page = await call(
          'listUsers',
          { limit: 3, ...(cursor ? { cursor } : {}) },
          { session },
        );
        seen.push(...page.structuredContent.items.map((/** @type {any} */ i) => i.id));
        cursor = page.structuredContent.next_cursor ?? undefined;
      } while (cursor);
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen.length).toBe(PEOPLE.length + 1);
    });

    // 3. Sessions: references and cursors are bound to the session that made them.
    it('3. a reference or cursor of session A is refused in session B; one person, one ref per session', async () => {
      const a = await initialize();
      const b = await initialize();
      expect(a).not.toBe(b);
      const listA = await call('listUsers', { limit: 2 }, { session: a });
      const refA = listA.structuredContent.items.find((/** @type {any} */ i) =>
        i.id.startsWith('ref:'),
      ).id;
      const cursorA = listA.structuredContent.next_cursor;
      expect(cursorA).toBeTruthy();

      // Session B lists too: its own references are made there.
      await call('listUsers', { limit: 100 }, { session: b });
      const inB = await call('getUser', { userId: refA }, { session: b });
      expect(inB.isError).toBe(true);
      const cursorInB = await call('listUsers', { limit: 2, cursor: cursorA }, { session: b });
      expect(cursorInB.isError).toBe(true);

      // The same person in A and B has different references; in A the same one each time.
      const sameA = await call('getUser', { userId: refA }, { session: a });
      expect(sameA.structuredContent.id).toBe(refA);
      const personA = await personOfRefs(a);
      const personB = await personOfRefs(b);
      const refInB = [...personB.entries()].find(([, email]) => email === personA.get(refA))?.[0];
      expect(refInB).toBeTruthy();
      expect(refInB).not.toBe(refA);
    });

    // 4. Clients that send no session header.
    it('4. initialize gives a new session each time; a client without one gets no references', async () => {
      const first = await initialize();
      const second = await initialize();
      expect(first).toMatch(/^[0-9a-f-]{36}$/);
      expect(second).toMatch(/^[0-9a-f-]{36}$/);
      expect(second).not.toBe(first);

      expect((await call('getMe', {}, { session: null })).isError).toBeFalsy();
      expect((await call('listPseudonyms', {}, { session: null })).isError).toBeFalsy();
      expect((await call('getUser', { userId: 'self' }, { session: null })).isError).toBeFalsy();
      if (mode === 'pseudo_ref') {
        const byLabel = await call('getUser', { userId: pseudoOf('anna') }, { session: null });
        expect(byLabel.isError).toBeFalsy();
        expect(byLabel.structuredContent.id).toBe(pseudoOf('anna'));
      }

      const listing = await call('listUsers', {}, { session: null });
      expect(listing.isError).toBe(true);
      expect(textOf(listing)).toContain('keeps no MCP session');
      const ref = await call('getUser', { userId: 'ref:' + 'Q'.repeat(43) }, { session: null });
      expect(ref.isError).toBe(true);
    });

    // 5. A JSON-RPC batch: one call's forms never reach another call.
    it('5. in one batch a pseudonym and a listing give different forms; two forms of one person stay apart', async () => {
      const session = await initialize();
      const listing = await call('listUsers', { limit: 100 }, { session });
      const annaRef = await personOfRefs(session).then(
        (people) => [...people.entries()].find(([, email]) => email === PEOPLE[0].email)?.[0],
      );
      expect(annaRef).toBeTruthy();
      expect(listing.structuredContent.items.map((/** @type {any} */ i) => i.id)).toContain(
        annaRef,
      );

      if (mode === 'pseudo_ref') {
        const batch = await post(
          [
            {
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'getUser', arguments: { userId: pseudoOf('anna') } },
            },
            {
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: { name: 'listUsers', arguments: { limit: 100 } },
            },
          ],
          { session },
        );
        expect(batch.status).toBe(200);
        const [one, many] = batch.body;
        expect(one.result.structuredContent.id).toBe(pseudoOf('anna'));
        const rowIds = many.result.structuredContent.items.map((/** @type {any} */ i) => i.id);
        expect(rowIds).not.toContain(pseudoOf('anna'));
        expect(rowIds.some((/** @type {string} */ id) => id.startsWith('ref:'))).toBe(true);

        // One person by reference and by label in one batch: each keeps its own form.
        const mixed = await post(
          [
            {
              jsonrpc: '2.0',
              id: 3,
              method: 'tools/call',
              params: { name: 'getUser', arguments: { userId: annaRef } },
            },
            {
              jsonrpc: '2.0',
              id: 4,
              method: 'tools/call',
              params: { name: 'getUser', arguments: { userId: pseudoOf('anna') } },
            },
          ],
          { session },
        );
        expect(mixed.body[0].result.structuredContent.id).toBe(annaRef);
        expect(mixed.body[1].result.structuredContent.id).toBe(pseudoOf('anna'));
      }
    });

    // 6. A staged entry by reference runs from the web after its session is gone.
    it('6. an entry staged by reference runs after the session row is gone; another session sees it redacted', async () => {
      await resetList();
      const session = await initialize();
      const ref = await refFor('liisa');
      const staged = await call(
        'updateUser',
        { userId: ref, body: { title: 'Ran from the web' } },
        { session },
      );
      expect(staged.isError, textOf(staged)).toBeFalsy();

      const other = await initialize();
      const seenElsewhere = await call('getCommitList', {}, { session: other });
      const entry = seenElsewhere.structuredContent.commitList[0];
      expect(entry.params.userId).toBe('redacted');
      expect(JSON.stringify(entry)).not.toContain(PEOPLE[1].email);

      // The session is gone (expired, or removed): the entry still runs.
      await t.pool.query('DELETE FROM mcp_identity_sessions WHERE owner_user_id = $1', [t.adminId]);
      await setDbMcpLock(t.pool, { userId: t.adminId, locked: true });
      const state = await getDbMcpState(t.pool, t.adminId);
      const item = state.commitList[0];
      const result = await runDbMcpSelection(t.pool, {
        userId: t.adminId,
        selections: [{ id: item.id, hash: selectionValue(item).split(':')[1] }],
        spec,
        callApi: internalCall(t),
        opsById,
        actorUserId: t.adminId,
      });
      expect(result.status, JSON.stringify(result.failed)).toBe('ran');
      const { rows } = await t.pool.query('SELECT title FROM users WHERE id = $1', [ids.liisa]);
      expect(rows[0].title).toBe('Ran from the web');
      await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
      await resetList();
    });

    // 7. The checks do not join: an earlier entry of another form is treated as another person.
    it('7. an action by label answers the same for the same person and for another one, after a reference', async () => {
      /**
       * The arguments of one action for one person (by reference or label) in one group.
       * @param {string} action
       * @param {string} user
       * @param {string} [title]
       */
      const argsFor = (action, user, title = 'Title') => {
        if (action === 'updateUser') return { userId: user, body: { title } };
        if (action === 'deleteUser') return { userId: user };
        return { userId: user, groupId: action === 'grantMembership' ? 'helpers' : 'team' };
      };
      const actions = ['deleteUser', 'revokeMembership', 'grantMembership', 'updateUser'];
      /** @type {Record<string, { isError: boolean, staged: unknown }>} */
      const outcomes = {};
      for (const target of ['anna', 'kayttaja']) {
        for (const action of actions) {
          await resetList();
          const session = await initialize();
          const ref = await refFor('anna');
          const first = await call(action, argsFor(action, ref, 'First'), { session });
          expect(first.isError, textOf(first)).toBeFalsy();
          // The same person again in another form: the label, or a second reference (ref_only).
          const form = mode === 'pseudo_ref' ? pseudoOf(target) : await refFor(target);
          const second = await call(action, argsFor(action, form, 'Second'), { session });
          outcomes[`${target}|${action}`] = {
            isError: Boolean(second.isError),
            staged: second.structuredContent?.staged ?? null,
          };
        }
      }
      for (const action of actions) {
        expect(outcomes[`anna|${action}`], action).toEqual(outcomes[`kayttaja|${action}`]);
        expect(outcomes[`anna|${action}`].staged, action).toBe(true);
      }
      await resetList();
    });

    // 8. A moved label: the entry does not run, from the web runs and the executions.
    if (mode === 'pseudo_ref')
      it('8. an entry whose label moved does not run, in the web run and the execution', async () => {
        await resetList();
        const session = await initialize();
        const staged = await call(
          'updateUser',
          { userId: pseudoOf('matti'), body: { title: 'Labelled' } },
          { session },
        );
        expect(staged.isError, textOf(staged)).toBeFalsy();
        // The label moves to another person after the entry was staged.
        await t.pool.query(
          'UPDATE mcp_pseudonyms SET subject_id = $2 WHERE owner_user_id = $1 AND pseudonym = $3',
          [t.adminId, subjects.juho, LABELS.matti],
        );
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
        expect(
          (await t.pool.query('SELECT title FROM users WHERE id = $1', [ids.matti])).rows[0].title,
        ).not.toBe('Labelled');

        const execution = await executeDbMcpCommitList(t.pool, {
          userId: t.adminId,
          callApi: internalCall(t),
          opsById,
        });
        expect(execution.ok).toBe(false);
        expect(/** @type {any} */ (execution).error).toContain('belongs to another person');
        expect((await getDbMcpState(t.pool, t.adminId)).commitList).toHaveLength(1);
        await setDbMcpLock(t.pool, { userId: t.adminId, locked: false });
        await resetList();
      });

    // 9. Each lookup by label is audited once, and restricted audit answers show no target.
    if (mode === 'pseudo_ref')
      it('9. one lookup event per lookup by label, and restricted audit events show no target', async () => {
        await resetList();
        const session = await initialize();
        const count = async () =>
          (
            await t.pool.query(
              "SELECT count(*)::int AS n FROM audit_events WHERE action = 'mcp.pseudonym_lookup' AND actor_user_id = $1",
              [t.adminId],
            )
          ).rows[0].n;
        const before = await count();
        await call('getUser', { userId: pseudoOf('anna') }, { session });
        expect(await count()).toBe(before + 1);
        // A reference is not a label lookup: nothing is written.
        await call('getUser', { userId: await refFor('anna') }, { session });
        expect(await count()).toBe(before + 1);

        const events = await call('listAuditEvents', { limit: 100 }, { session });
        const text = textOf(events);
        expect(text).not.toContain(ids.anna);
        for (const event of events.structuredContent.items) {
          expect(event).not.toHaveProperty('actor_user_id');
          expect(
            Object.keys(event.details ?? {}).every((k) => k === 'status' || k === 'error'),
          ).toBe(true);
        }
        expect(text).not.toMatch(ADMIN_EMAIL_PATTERN);
      });
  });

  // 10. Open mode is unchanged: identity is not shown, and the labels are not used.
  describe('open mode', () => {
    beforeAll(async () => {
      await setMcpIdentityMode(t.pool, scope, 'open');
    });

    it('10. open answers carry plain ids, no identity record, and no restricted tools', async () => {
      await resetList();
      const session = await initialize();
      const user = await call('getUser', { userId: ids.anna }, { session });
      expect(user.structuredContent.id).toBe(ids.anna);
      expect(user.structuredContent.email).toBe(PEOPLE[0].email);
      const staged = await call(
        'updateUser',
        { userId: ids.anna, body: { title: 'Open' } },
        { session },
      );
      expect(staged.isError, textOf(staged)).toBeFalsy();
      const list = await call('getCommitList', {}, { session });
      const item = list.structuredContent.commitList[0];
      expect(item).not.toHaveProperty('identity');
      expect(item.params.userId).toBe(ids.anna);
      const names = mcpTools(spec, 'open').map((tool) => tool.name);
      expect(names).not.toContain('listPseudonyms');
      await resetList();
    });
  });
});
