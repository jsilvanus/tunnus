import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as client from 'openid-client';
import { createUser } from '../src/accounts.js';
import { createAgent, pauseAgent, resumeAgent } from '../src/agents.js';
import { browser, POST_LOGOUT, REDIRECT, startTunnus } from './helpers/harness.js';
import { runCleanupToCompletion } from './helpers/cleanup.js';

/**
 * Agent sign-in in the agent's own browser, approved by the owner in the owner's browser
 * (docs/agent-accounts-plan.md, phase 4). Two cookie jars per scenario: the agent's and the
 * owner's. The code is read from the agent's page as a person would read it, and typed into the
 * owner's page. Everything after the approval is oidc-provider's own code path.
 */

const SCOPE = 'openid email profile offline_access groups';
const CODE_SHAPE = /^[2-9A-HJKMNPQRSTVWXYZ]{4} [2-9A-HJKMNPQRSTVWXYZ]{4}$/;

const base = {
  redirect_uris: [REDIRECT],
  post_logout_redirect_uris: [POST_LOGOUT],
  token_endpoint_auth_method: 'client_secret_post',
  grant_types: ['authorization_code', 'refresh_token'],
};
/** Clients named by what they do with agents. The secret is `<client_id>-secret`. */
const CLIENTS = [
  {
    ...base,
    client_id: 'agent-app',
    client_secret: 'agent-app-secret',
    first_party: true,
    allow_agents: true,
  },
  {
    ...base,
    client_id: 'second-app',
    client_secret: 'second-app-secret',
    first_party: true,
    allow_agents: true,
  },
  { ...base, client_id: 'refuse-app', client_secret: 'refuse-app-secret', first_party: true },
  {
    ...base,
    client_id: 'third-app',
    client_secret: 'third-app-secret',
    first_party: false,
    allow_agents: true,
  },
];

/** @typedef {Awaited<ReturnType<typeof startTunnus>>} Harness */
/** @type {Harness} */
let h;
/** @type {Harness} */
let off;

beforeAll(async () => {
  h = await startTunnus({
    schema: 'tunnus_agent_login',
    env: { AGENTS_ENABLED: 'true', ALLOWED_RESOURCE_ORIGINS: 'https://api.example.org' },
    clients: CLIENTS,
  });
  off = await startTunnus({ schema: 'tunnus_agent_login_off', env: {}, clients: CLIENTS });
});
afterAll(async () => {
  await h?.close();
  await off?.close();
});

/** @type {Map<string, any>} */
const configs = new Map();

/**
 * The openid-client configuration of one client, discovered once per harness.
 * @param {Harness} hh
 * @param {string} cid
 */
async function rpFor(hh, cid) {
  const key = `${hh.issuer}|${cid}`;
  if (!configs.has(key)) {
    const secret = `${cid}-secret`;
    configs.set(
      key,
      await client.discovery(
        new URL(hh.issuer),
        cid,
        { client_secret: secret },
        client.ClientSecretPost(secret),
        { execute: [client.allowInsecureRequests] },
      ),
    );
  }
  return configs.get(key);
}

/**
 * Start an authorization request for a client in this browser. `path` is the interaction path the
 * page is on (undefined when the page is a refusal).
 * @param {Harness} hh
 * @param {ReturnType<typeof browser>} b
 * @param {string} cid
 * @param {Record<string, string>} [extra]
 */
async function authorize(hh, b, cid, extra = {}) {
  const cfg = await rpFor(hh, cid);
  const verifier = client.randomPKCECodeVerifier();
  const state = client.randomState();
  const url = client.buildAuthorizationUrl(cfg, {
    redirect_uri: REDIRECT,
    scope: SCOPE,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    state,
    ...extra,
  });
  const page = await b.go(url.href);
  return { page, cfg, verifier, state, path: hh.interactionPath(page.body) };
}

/**
 * A person with groups, signed in to the account pages in a browser of their own.
 * @param {Harness} hh
 * @param {string} email
 * @param {string[]} [groups]
 */
async function person(hh, email, groups = []) {
  const id = await createUser(hh.pool, email, [], email.split('@')[0]);
  for (const name of groups) {
    await hh.pool.query('INSERT INTO groups (name) VALUES ($1) ON CONFLICT DO NOTHING', [name]);
    await hh.pool.query(
      'INSERT INTO user_groups (user_id, group_id) SELECT $1, id FROM groups WHERE name = $2',
      [id, name],
    );
  }
  return { id, email };
}

/**
 * The owner's own browser, signed in to /account with the mailed code.
 * @param {Harness} hh
 * @param {string} email
 * @param {'en' | 'fi' | 'sv'} [locale]
 */
async function ownerBrowser(hh, email, locale = 'en') {
  const b = browser(locale);
  const before = hh.mails.length;
  await b.post(`${hh.issuer}/account/login`, { email });
  await vi.waitFor(() => expect(hh.mails.length).toBeGreaterThan(before));
  await b.post(`${hh.issuer}/account/login/code`, {
    code: /** @type {any} */ (hh.mails.at(-1)).code,
  });
  return b;
}

/**
 * The CSRF token of an owner page.
 * @param {Harness} hh
 * @param {ReturnType<typeof browser>} b
 * @param {string} path
 */
async function csrfOn(hh, b, path) {
  const { body } = await b.go(`${hh.issuer}${path}`);
  const match = /name="csrf" value="([^"]+)"/.exec(body);
  if (!match) throw new Error(`no csrf token on ${path}`);
  return match[1];
}

/** The interaction uid at the end of an interaction path. */
const uidOf = (/** @type {string | undefined} */ p) =>
  String(p ?? '')
    .split('/')
    .at(-1) ?? '';

/** The code as the agent's page shows it. */
const codeOn = (/** @type {string} */ body) =>
  /class="agent-login-code"[^>]*>([^<]+)</.exec(body)?.[1];

/**
 * The agent's browser asks for a code (the button on the sign-in page).
 * @param {Harness} hh
 * @param {ReturnType<typeof browser>} ba
 * @param {{ path?: string }} a
 */
const requestCode = (hh, ba, a) => ba.post(`${hh.origin}${a.path}/agent`, {});

/**
 * The owner types a code, then picks an agent and approves. Without `agentId` the code page's
 * answer is returned (the wrong-code path). The confirm step's hidden fields are read from the
 * page, the way a browser submits them.
 * @param {Harness} hh
 * @param {ReturnType<typeof browser>} bo
 * @param {string} code
 * @param {string} [agentId]
 */
async function approveWith(hh, bo, code, agentId) {
  const csrf = await csrfOn(hh, bo, '/account/agents/approve');
  const first = await bo.post(`${hh.issuer}/account/agents/approve`, { csrf, code });
  if (agentId === undefined) return first;
  // The confirm form must carry the radio buttons and hidden fields, or a browser could not submit
  // the owner's choice. When the page offers agents, the chosen id has to be one of its radios.
  const confirmForm =
    /<form method="post" action="[^"]*\/account\/agents\/approve\/confirm">([\s\S]*?)<\/form>/.exec(
      first.body,
    )?.[1];
  if (confirmForm !== undefined) {
    expect(confirmForm).toContain('name="agent"');
    expect(confirmForm).toContain('name="code"');
    expect(confirmForm).toContain('name="csrf"');
  }
  const hidden = /name="code" value="([^"]+)"/.exec(first.body)?.[1] ?? code;
  const csrfConfirm = /name="csrf" value="([^"]+)"/.exec(first.body)?.[1] ?? csrf;
  return bo.post(`${hh.issuer}/account/agents/approve/confirm`, {
    csrf: csrfConfirm,
    code: hidden,
    agent: agentId,
  });
}

/**
 * The agent's page, as its refresh or its Continue button fetches it.
 * @param {Harness} hh
 * @param {ReturnType<typeof browser>} ba
 * @param {{ path?: string }} a
 */
const agentPageAgain = (hh, ba, a) => ba.go(`${hh.origin}${a.path}/agent`);

/** @param {string} jwt */
const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

/** @param {string} uid */
const rowOf = async (/** @type {Harness} */ hh, uid) =>
  (await hh.pool.query('SELECT * FROM agent_logins WHERE interaction_uid = $1', [uid])).rows[0];

/**
 * A complete agent sign-in: the agent's browser asks for a code, the owner approves it, and the
 * agent's page finishes the sign-in. prompt=consent gives the grant offline_access, so a refresh
 * token is issued (as in agents.clients.integration.test.js); the consent page is then answered in
 * the agent's browser. Returns the agent's browser, the code and the tokens.
 * @param {Harness} hh
 * @param {{ owner: { email: string }, agent: { id: string } }} who
 * @param {Record<string, string>} [extra] more authorization request parameters
 */
async function agentSignIn(hh, { owner, agent }, extra = {}) {
  const ba = browser('en');
  const a = await authorize(hh, ba, 'agent-app', { prompt: 'consent', ...extra });
  const page = await requestCode(hh, ba, a);
  const code = /** @type {string} */ (codeOn(page.body));
  const bo = await ownerBrowser(hh, owner.email);
  await approveWith(hh, bo, code, agent.id);
  let done = await agentPageAgain(hh, ba, a);
  if (!done.finalUrl.startsWith(REDIRECT)) {
    const next = /** @type {string} */ (hh.interactionPath(done.body));
    done = await ba.post(`${hh.origin}${next}/confirm`, {});
  }
  const tokens = await client.authorizationCodeGrant(a.cfg, new URL(done.finalUrl), {
    pkceCodeVerifier: a.verifier,
    expectedState: a.state,
    idTokenExpected: true,
  });
  return { ba, a, code, bo, done, tokens };
}

describe('an agent signs in through its own browser', () => {
  it('shows the button, the code and the approval address, and ends with tokens that name an agent', async () => {
    const owner = await person(h, 'flow.owner@example.org', ['staff']);
    const agent = await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Flow agent', {
      groups: ['staff'],
    });
    const ba = browser('en');
    const a = await authorize(h, ba, 'agent-app');
    expect(a.page.body).toContain('/agent"');
    expect(a.page.body).toContain('Sign in as an agent');

    const page = await requestCode(h, ba, a);
    const code = /** @type {string} */ (codeOn(page.body));
    expect(code).toMatch(CODE_SHAPE);
    expect(page.body).toContain(`${h.issuer}/account/agents/approve`);
    expect(page.body).toContain('valid for 10 minutes');
    expect(page.body).toContain('<meta http-equiv="refresh" content="5">');
    expect(page.body).not.toContain('<script');
    expect(page.finalUrl).not.toContain(code.replace(' ', ''));

    // A refresh shows the same code: the page derives it again from the stored request.
    expect(codeOn((await agentPageAgain(h, ba, a)).body)).toBe(code);

    const bo = await ownerBrowser(h, owner.email);
    const lastLogin = (
      await h.pool.query('SELECT last_login_at FROM users WHERE id = $1', [owner.id])
    ).rows[0].last_login_at;
    const approved = await approveWith(h, bo, code, agent.id);
    expect(approved.res.status).toBe(200);
    expect(approved.body).toContain('continues by itself');

    const done = await agentPageAgain(h, ba, a);
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
    const tokens = await client.authorizationCodeGrant(a.cfg, new URL(done.finalUrl), {
      pkceCodeVerifier: a.verifier,
      expectedState: a.state,
      idTokenExpected: true,
    });
    expect(claimsOf(/** @type {string} */ (tokens.id_token))).toMatchObject({
      sub: agent.id,
      account_type: 'agent',
      agent_owner: { sub: owner.id },
    });
    const idClaims = claimsOf(/** @type {string} */ (tokens.id_token));
    expect(idClaims.email).toBeUndefined();
    expect(idClaims.groups).toEqual(['staff']);

    // The agent's sign-in never touches the owner's last login.
    const after = (await h.pool.query('SELECT last_login_at FROM users WHERE id = $1', [owner.id]))
      .rows[0].last_login_at;
    expect(after).toEqual(lastLogin);

    // The request is used up, and the audit trail names the owner, the agent and the client.
    const row = await rowOf(h, a.path?.split('/').at(-1) ?? '');
    expect(row.consumed_at).not.toBeNull();
    const approvals = (
      await h.pool.query(
        "SELECT actor_user_id, target_id, details FROM audit_events WHERE action = 'user.agent_login_approved' AND target_id = $1",
        [agent.id],
      )
    ).rows;
    expect(approvals).toEqual([
      { actor_user_id: owner.id, target_id: agent.id, details: { client_id: 'agent-app' } },
    ]);
    const signins = (
      await h.pool.query(
        "SELECT actor_user_id FROM audit_events WHERE action = 'signin_agent' AND actor_user_id = $1",
        [agent.id],
      )
    ).rows;
    expect(signins.length).toBe(1);
  });

  it('stores only an HMAC of the code, and the approved request keeps no clear code', async () => {
    const owner = await person(h, 'stored.owner@example.org');
    const agent = await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Stored agent');
    const ba = browser('en');
    const a = await authorize(h, ba, 'agent-app');
    const code = /** @type {string} */ (codeOn((await requestCode(h, ba, a)).body));
    const uid = uidOf(a.path);
    const row = await rowOf(h, uid);
    const everything = JSON.stringify((await h.pool.query('SELECT * FROM agent_logins')).rows);
    expect(everything).not.toContain(code);
    expect(everything).not.toContain(code.replace(' ', ''));
    expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.code_hash).not.toContain(code.replace(' ', ''));
    await approveWith(h, await ownerBrowser(h, owner.email), code, agent.id);
    expect((await rowOf(h, uid)).approved_agent_id).toBe(agent.id);
  });

  it('shows the same code on refresh, and a new code only after the old one expired', async () => {
    const owner = await person(h, 'renew.owner@example.org');
    const agent = await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Renew agent');
    const ba = browser('en');
    const a = await authorize(h, ba, 'agent-app');
    const uid = uidOf(a.path);
    const first = /** @type {string} */ (codeOn((await requestCode(h, ba, a)).body));

    await h.pool.query(
      "UPDATE agent_logins SET expires_at = now() - interval '1 second' WHERE interaction_uid = $1",
      [uid],
    );
    const expired = await agentPageAgain(h, ba, a);
    expect(expired.res.status).toBe(400);
    expect(expired.body).toContain('The code has expired');
    expect(expired.body).toContain('New code');
    expect(expired.body).not.toContain('http-equiv="refresh"');

    const second = /** @type {string} */ (codeOn((await requestCode(h, ba, a)).body));
    expect(second).toMatch(CODE_SHAPE);
    expect(second).not.toBe(first);
    // The first code no longer works for the owner, even though it was never approved.
    const bo = await ownerBrowser(h, owner.email);
    expect((await approveWith(h, bo, first)).body).toContain('The code is not valid');
    await approveWith(h, bo, second, agent.id);
    expect((await agentPageAgain(h, ba, a)).finalUrl.startsWith(REDIRECT)).toBe(true);
  });

  it('gives the same message for a wrong, an expired, an already approved and a used code', async () => {
    const owner = await person(h, 'codes.owner@example.org');
    const agent = await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Codes agent');
    const bo = await ownerBrowser(h, owner.email);
    const ba = browser('en');
    const a = await authorize(h, ba, 'agent-app');
    const uid = uidOf(a.path);

    const expiredCode = /** @type {string} */ (codeOn((await requestCode(h, ba, a)).body));
    const wrong = await approveWith(h, bo, 'ABCD EFGH');
    expect(wrong.res.status).toBe(400);
    expect(wrong.body).toContain('The code is not valid');
    await h.pool.query(
      "UPDATE agent_logins SET expires_at = now() - interval '1 second' WHERE interaction_uid = $1",
      [uid],
    );
    expect((await approveWith(h, bo, expiredCode)).body).toContain('The code is not valid');

    const code = /** @type {string} */ (codeOn((await requestCode(h, ba, a)).body));
    expect((await approveWith(h, bo, code, agent.id)).body).toContain('continues by itself');
    expect((await approveWith(h, bo, code, agent.id)).body).toContain('The code is not valid');
    expect((await approveWith(h, bo, code)).body).toContain('The code is not valid');

    const done = await agentPageAgain(h, ba, a);
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
    // Used: the owner's code is refused again, and the agent's page now says the request is over.
    expect((await approveWith(h, bo, code)).body).toContain('The code is not valid');
    const again = await agentPageAgain(h, ba, a);
    expect(again.res.status).toBe(400);
    expect(again.finalUrl.startsWith(REDIRECT)).toBe(false);
  });

  it('lets only the browser that holds the interaction finish: another browser gets the normal expired page', async () => {
    const owner = await person(h, 'other.browser@example.org');
    const agent = await createAgent(
      { pool: h.pool, config: h.config },
      owner.id,
      'Other browser agent',
    );
    const ba = browser('en');
    const a = await authorize(h, ba, 'agent-app');
    const uid = uidOf(a.path);
    const code = /** @type {string} */ (codeOn((await requestCode(h, ba, a)).body));
    await approveWith(h, await ownerBrowser(h, owner.email), code, agent.id);

    const stranger = browser('en');
    const refused = await stranger.go(`${h.origin}${a.path}/agent`);
    expect(refused.res.status).toBe(400);
    expect(refused.finalUrl.startsWith(REDIRECT)).toBe(false);
    expect((await rowOf(h, uid)).consumed_at).toBeNull();

    const done = await agentPageAgain(h, ba, a);
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
  });

  it("refuses someone else's agent and a paused agent, and stops the page of an agent paused after approval", async () => {
    const owner = await person(h, 'pausing.owner@example.org');
    const agent = await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Pausing agent');
    const other = await person(h, 'intruder.owner@example.org');
    const deps = { pool: h.pool, config: h.config, getProvider: () => h.holder.current };
    const ba = browser('en');
    const a = await authorize(h, ba, 'agent-app');
    const uid = uidOf(a.path);
    const code = /** @type {string} */ (codeOn((await requestCode(h, ba, a)).body));

    // Another person's owner page: no agents to pick, and a forged form naming this agent fails.
    const intruder = await approveWith(h, await ownerBrowser(h, other.email), code, agent.id);
    expect(intruder.res.status).toBe(400);
    expect(intruder.body).toContain('That agent cannot sign in now');
    expect((await rowOf(h, uid)).approved_agent_id).toBeNull();

    // A paused agent is not offered, and cannot be named either.
    await pauseAgent(deps, owner.id, agent.id);
    const bo = await ownerBrowser(h, owner.email);
    const paused = await approveWith(h, bo, code, agent.id);
    expect(paused.res.status).toBe(400);
    expect(paused.body).toContain('That agent cannot sign in now');
    expect((await rowOf(h, uid)).approved_agent_id).toBeNull();

    // Approved while the agent works, then paused: the page gives a message and stops refreshing.
    await resumeAgent({ pool: h.pool }, owner.id, agent.id);
    const approved = await approveWith(h, bo, code, agent.id);
    expect(approved.body).toContain('continues by itself');
    await pauseAgent(deps, owner.id, agent.id);
    const stopped = await agentPageAgain(h, ba, a);
    expect(stopped.res.status).toBe(403);
    expect(stopped.body).toContain('The agent cannot sign in');
    expect(stopped.body).not.toContain('http-equiv="refresh"');
    expect(stopped.finalUrl.startsWith(REDIRECT)).toBe(false);
  });

  it('refuses the sign-in when the owner was disabled between approval and finish', async () => {
    const owner = await person(h, 'disabled.owner@example.org');
    const agent = await createAgent(
      { pool: h.pool, config: h.config },
      owner.id,
      'Owner off agent',
    );
    const ba = browser('en');
    const a = await authorize(h, ba, 'agent-app');
    const code = /** @type {string} */ (codeOn((await requestCode(h, ba, a)).body));
    await approveWith(h, await ownerBrowser(h, owner.email), code, agent.id);

    await h.pool.query("UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = $1", [
      owner.id,
    ]);
    const page = await agentPageAgain(h, ba, a);
    expect(page.res.status).toBe(403);
    expect(page.body).toContain('The agent cannot sign in');
    expect(page.body).not.toContain('http-equiv="refresh"');
    expect(page.finalUrl.startsWith(REDIRECT)).toBe(false);
  });

  it('limits wrong codes per owner, and refuses even the right code after the limit', async () => {
    const owner = await person(h, 'guessing.owner@example.org');
    const agent = await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Guessed agent');
    const ba = browser('en');
    const a = await authorize(h, ba, 'agent-app');
    const uid = uidOf(a.path);
    const code = /** @type {string} */ (codeOn((await requestCode(h, ba, a)).body));
    const bo = await ownerBrowser(h, owner.email);

    for (let i = 0; i < 10; i++) {
      const wrong = await approveWith(h, bo, 'AAAA AAAA');
      expect(wrong.res.status, `wrong attempt ${i + 1}`).toBe(400);
    }
    const limited = await approveWith(h, bo, code, agent.id);
    expect(limited.res.status).toBe(429);
    expect(limited.body).toContain('Too many wrong codes');
    expect((await rowOf(h, uid)).approved_agent_id).toBeNull();

    const counted = await h.pool.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE action = 'user.agent_login_code_failed' AND actor_user_id = $1",
      [owner.id],
    );
    expect(counted.rows[0].n).toBe(10);
  });

  it('offers the button only when the feature is on and the client accepts agents; the POST is refused otherwise', async () => {
    const offBrowser = browser('en');
    const offPage = await authorize(off, offBrowser, 'agent-app');
    expect(offPage.page.body).not.toContain('/agent"');
    const offPost = await offBrowser.post(`${off.origin}${offPage.path}/agent`, {});
    expect(offPost.res.status).toBe(403);

    const refusing = browser('en');
    const refused = await authorize(h, refusing, 'refuse-app');
    expect(refused.page.body).not.toContain('/agent"');
    const post = await refusing.post(`${h.origin}${refused.path}/agent`, {});
    expect(post.res.status).toBe(403);
    expect(post.body).not.toContain('agent-login-code');
  });

  it('lets an agent open another accepting client without a new code, refuses a client that refuses agents, and shows consent to a third-party client', async () => {
    const owner = await person(h, 'second.owner@example.org', ['staff']);
    const agent = await createAgent(
      { pool: h.pool, config: h.config },
      owner.id,
      'Second client agent',
      {
        groups: ['staff'],
      },
    );
    const { ba } = await agentSignIn(h, { owner, agent });

    const second = await authorize(h, ba, 'second-app');
    expect(second.page.body).toContain('/continue"');
    const through = await ba.post(`${h.origin}${second.path}/continue`, {});
    expect(through.finalUrl.startsWith(REDIRECT)).toBe(true);
    const secondTokens = await client.authorizationCodeGrant(
      second.cfg,
      new URL(through.finalUrl),
      {
        pkceCodeVerifier: second.verifier,
        expectedState: second.state,
        idTokenExpected: true,
      },
    );
    expect(claimsOf(/** @type {string} */ (secondTokens.id_token))).toMatchObject({
      sub: agent.id,
      account_type: 'agent',
    });
    expect(
      (
        await h.pool.query(
          "SELECT count(*)::int AS n FROM agent_logins WHERE client_id = 'second-app'",
        )
      ).rows[0].n,
    ).toBe(0);

    const refusing = await authorize(h, ba, 'refuse-app');
    expect(refusing.page.res.status).toBe(403);
    expect(refusing.page.body).toContain('does not accept agent accounts');

    // A third-party client: the agent's browser still gets the consent page, as people do.
    const third = await authorize(h, ba, 'third-app');
    const cont = await ba.post(`${h.origin}${third.path}/continue`, {});
    expect(cont.body).toContain('/confirm"');
    const next = /** @type {string} */ (h.interactionPath(cont.body));
    const consented = await ba.post(`${h.origin}${next}/confirm`, {});
    expect(consented.finalUrl.startsWith(REDIRECT)).toBe(true);
  });

  it('refreshes the agent tokens until the owner pauses the agent', async () => {
    const owner = await person(h, 'refresh.owner@example.org', ['staff']);
    const agent = await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Refresh agent', {
      groups: ['staff'],
    });
    const { tokens } = await agentSignIn(h, { owner, agent });
    const cfg = await rpFor(h, 'agent-app');
    const again = await client.refreshTokenGrant(cfg, /** @type {string} */ (tokens.refresh_token));
    expect(claimsOf(/** @type {string} */ (again.id_token))).toMatchObject({ sub: agent.id });

    await pauseAgent(
      { pool: h.pool, config: h.config, getProvider: () => h.holder.current },
      owner.id,
      agent.id,
    );
    await expect(
      client.refreshTokenGrant(cfg, /** @type {string} */ (again.refresh_token)),
    ).rejects.toThrow();
  });

  it('keeps an agent token out of the integrations API', async () => {
    const owner = await person(h, 'integrations.owner@example.org');
    const agent = await createAgent(
      { pool: h.pool, config: h.config },
      owner.id,
      'Integrations agent',
    );
    // A resource indicator makes the access token a JWT, which is what the integrations API reads.
    const { tokens } = await agentSignIn(
      h,
      { owner, agent },
      { resource: 'https://api.example.org' },
    );
    expect(String(tokens.access_token).split('.')).toHaveLength(3);
    const res = await fetch(`${h.issuer}/api/v1/integrations`, {
      headers: {
        'X-Client-Id': 'agent-app',
        'X-Client-Secret': 'agent-app-secret',
        authorization: `Bearer ${tokens.access_token}`,
      },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'forbidden' });
  });

  it("links the approval page from the owner's agents page and from the account page", async () => {
    const owner = await person(h, 'links.owner@example.org');
    await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Link agent');
    const bo = await ownerBrowser(h, owner.email);
    const list = await bo.go(`${h.issuer}/account/agents`);
    expect(list.body).toContain('/account/agents/approve"');
    const account = await bo.go(`${h.issuer}/account`);
    expect(account.body).toContain('/account/agents/approve"');
  });

  it('ends the real provider session when the agent signs out, and shows the managed page before that', async () => {
    const owner = await person(h, 'signout.owner@example.org');
    const agent = await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Sign-out agent');
    const { ba } = await agentSignIn(h, { owner, agent });

    const managed = await ba.go(`${h.issuer}/account`);
    expect(managed.res.status).toBe(403);
    expect(managed.body).toContain('Managed by its owner');
    const csrf = /name="csrf" value="([^"]+)"/.exec(managed.body)?.[1];
    expect(csrf).toBeTruthy();

    const sessionsBefore = (
      await h.pool.query(
        "SELECT count(*)::int AS n FROM oidc_payloads WHERE type = 'Session' AND payload->>'accountId' = $1",
        [agent.id],
      )
    ).rows[0].n;
    expect(sessionsBefore).toBeGreaterThan(0);

    await ba.post(`${h.issuer}/account/logout`, { csrf: /** @type {string} */ (csrf) });
    const sessionsAfter = (
      await h.pool.query(
        "SELECT count(*)::int AS n FROM oidc_payloads WHERE type = 'Session' AND payload->>'accountId' = $1",
        [agent.id],
      )
    ).rows[0].n;
    expect(sessionsAfter).toBe(0);
    const after = await ba.go(`${h.issuer}/account`);
    expect(after.body).not.toContain('Managed by its owner');
  });
});

describe('expired rows', () => {
  it('are removed by cleanup once they are a day old', async () => {
    await h.pool.query(
      `INSERT INTO agent_logins (interaction_uid, request_id, code_hash, client_id, expires_at)
       VALUES ('old-request', gen_random_uuid(), 'x', 'agent-app', now() - interval '2 days'),
              ('new-request', gen_random_uuid(), 'y', 'agent-app', now() - interval '1 hour')`,
    );
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const result = await runCleanupToCompletion({
      pool: h.pool,
      config: h.config,
      mailer: /** @type {any} */ ({ sendInactiveWarning: async () => {} }),
      logger,
      metrics: undefined,
      getProvider: () => h.holder.current,
    });
    expect(result).toMatchObject({ agentLogins: 1, errors: [] });
    const left = (
      await h.pool.query(
        "SELECT interaction_uid FROM agent_logins WHERE interaction_uid IN ('old-request', 'new-request') ORDER BY interaction_uid",
      )
    ).rows;
    expect(left.map((r) => r.interaction_uid)).toEqual(['new-request']);
  });
});

describe('the owner pages warn, show the elapsed time, and the agent page shows the address', () => {
  const CAUTION_EN =
    'Approve only if you were expecting this code from your own agent. Do not approve a code that someone else sent you.';
  const CAUTION_FI =
    'Hyväksy vain, jos odotit tätä koodia omalta agentiltasi. Älä hyväksy koodia, jonka joku muu lähetti sinulle.';

  it('warns on the code page and on the confirm page, above the Approve button', async () => {
    const owner = await person(h, 'warn.owner@example.org', ['staff']);
    await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Warn agent', {
      groups: ['staff'],
    });
    const ba = browser('en');
    const a = await authorize(h, ba, 'agent-app');
    const code = /** @type {string} */ (codeOn((await requestCode(h, ba, a)).body));

    const bo = await ownerBrowser(h, owner.email);
    const codePage = await bo.go(`${h.issuer}/account/agents/approve`);
    expect(codePage.body).toContain(CAUTION_EN);

    const confirm = await approveWith(h, bo, code);
    expect(confirm.body).toContain('Approve this sign-in?');
    const warningAt = confirm.body.indexOf(CAUTION_EN);
    expect(warningAt).toBeGreaterThan(-1);
    expect(confirm.body.indexOf('<button>Approve</button>')).toBeGreaterThan(warningAt);
    expect(confirm.body.slice(0, warningAt)).toContain('class="error-box"');
  });

  it('shows the same warning in Finnish', async () => {
    const owner = await person(h, 'warn.fi@example.org', ['staff']);
    const bo = await ownerBrowser(h, owner.email, 'fi');
    const codePage = await bo.go(`${h.issuer}/account/agents/approve`);
    expect(codePage.body).toContain(CAUTION_FI);
  });

  it('shows the elapsed time from the database: less than a minute, then whole minutes', async () => {
    const owner = await person(h, 'elapsed.owner@example.org', ['staff']);
    await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Elapsed agent', {
      groups: ['staff'],
    });
    const ba = browser('en');
    const a = await authorize(h, ba, 'agent-app');
    const code = /** @type {string} */ (codeOn((await requestCode(h, ba, a)).body));
    const bo = await ownerBrowser(h, owner.email);

    const fresh = await approveWith(h, bo, code);
    expect(fresh.body).toContain('Requested: less than a minute ago');

    // Backdate the request by five and a half minutes; the page must count from the database.
    await h.pool.query(
      "UPDATE agent_logins SET created_at = now() - interval '5 minutes 30 seconds' WHERE interaction_uid = $1",
      [uidOf(a.path)],
    );
    const older = await approveWith(h, bo, code);
    expect(older.body).toContain('Requested: 5 min ago');
  });

  it('puts the approval address on a line of its own, with the application name', async () => {
    const ba = browser('en');
    const a = await authorize(h, ba, 'agent-app');
    const page = await requestCode(h, ba, a);
    const line = /<p class="agent-login-url"[^>]*><code>([^<]+)<\/code><\/p>/.exec(page.body);
    expect(line?.[1]).toBe(`${h.issuer}/account/agents/approve`);
    expect(page.body).toContain(
      'Give this code to your owner. The owner approves it at this address:',
    );
    expect(page.body).toContain('<strong>Application:</strong> agent-app');
  });

  it('gives the Finnish agent page the same address line', async () => {
    const ba = browser('fi');
    const a = await authorize(h, ba, 'agent-app');
    const page = await requestCode(h, ba, a);
    expect(page.body).toContain(
      'Anna tämä koodi omistajallesi. Omistaja hyväksyy sen tässä osoitteessa:',
    );
    expect(page.body).toContain(
      `<p class="agent-login-url" style="margin:.2rem 0"><code>${h.issuer}/account/agents/approve</code></p>`,
    );
  });
});
