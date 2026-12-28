import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as client from 'openid-client';
import { createUser } from '../src/accounts.js';
import { createAgent, pauseAgent } from '../src/agents.js';
import { t } from '../src/i18n.js';
import { browser, POST_LOGOUT, REDIRECT, signInThrough, startTunnus } from './helpers/harness.js';

/**
 * "Continue as" an agent in the owner's own browser (docs/agent-accounts-plan.md, phase 5). The
 * owner signs in, the authorization request shows the continue page, the owner picks one of
 * their agents, and the tokens are the agent's. The owner's own session must not change at all.
 */

const SCOPE = 'openid email profile offline_access groups';

const base = {
  redirect_uris: [REDIRECT],
  post_logout_redirect_uris: [POST_LOGOUT],
  token_endpoint_auth_method: 'client_secret_post',
  grant_types: ['authorization_code', 'refresh_token'],
};
const CLIENTS = [
  {
    ...base,
    client_id: 'first-app',
    client_secret: 'first-app-secret',
    first_party: true,
    allow_agents: true,
  },
  {
    ...base,
    client_id: 'third-app',
    client_secret: 'third-app-secret',
    first_party: false,
    allow_agents: true,
  },
  {
    ...base,
    client_id: 'plain-app',
    client_secret: 'plain-app-secret',
    first_party: true,
  },
  {
    redirect_uris: [REDIRECT],
    client_id: 'mcp-app',
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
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
    schema: 'tunnus_continue_as',
    env: {
      AGENTS_ENABLED: 'true',
      MCP_OAUTH_ENABLED: 'true',
      RATE_LIMIT_IP_PER_HOUR: '1000',
      RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE: '1000',
    },
    clients: CLIENTS,
  });
  off = await startTunnus({
    schema: 'tunnus_continue_as_off',
    env: {
      MCP_OAUTH_ENABLED: 'true',
      RATE_LIMIT_IP_PER_HOUR: '1000',
      RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE: '1000',
    },
    clients: CLIENTS,
  });
});
afterAll(async () => {
  await h?.close();
  await off?.close();
});

/** @type {Map<string, any>} */
const configs = new Map();

/**
 * @param {Harness} hh
 * @param {string} cid
 */
async function rpFor(hh, cid) {
  const key = `${hh.issuer}|${cid}`;
  if (!configs.has(key)) {
    // mcp-app and metadata-document clients (client_id is a URL) are public: no secret.
    const isPublic = cid === 'mcp-app' || cid.startsWith('http');
    const secret = isPublic ? undefined : `${cid}-secret`;
    configs.set(
      key,
      await client.discovery(
        new URL(hh.issuer),
        cid,
        secret ? { client_secret: secret } : {},
        secret ? client.ClientSecretPost(secret) : client.None(),
        { execute: [client.allowInsecureRequests] },
      ),
    );
  }
  return configs.get(key);
}

/**
 * Start an authorization request for a client in this browser.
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
 * A person with groups.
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
 * The owner's own browser. It holds two sessions: the account pages' session (signed in to /account
 * with the mailed code), and the OIDC session that a sign-in through a first-party client leaves
 * behind. The continue page exists only when the OIDC session does.
 * @param {Harness} hh
 * @param {string} email
 */
async function ownerBrowser(hh, email) {
  const b = browser('fi');
  const before = hh.mails.length;
  await b.post(`${hh.issuer}/account/login`, { email });
  await vi.waitFor(() => expect(hh.mails.length).toBeGreaterThan(before));
  await b.post(`${hh.issuer}/account/login/code`, {
    code: /** @type {any} */ (hh.mails.at(-1)).code,
  });
  const started = await authorize(hh, b, 'first-app');
  const signedIn = await signInThrough(hh, b, /** @type {string} */ (started.path), email, 'Owner');
  expect(signedIn.finalUrl.startsWith(REDIRECT), signedIn.finalUrl).toBe(true);
  return b;
}

/** @param {string} jwt */
const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

/**
 * Every stored row of the owner's session and grants, as JSON. Equal strings mean equal rows:
 * the same jti, uid, accountId, authorizations, expiry and everything else in the payload.
 * @param {Harness} hh
 * @param {string} ownerId
 */
async function ownerRows(hh, ownerId) {
  const { rows } = await hh.pool.query(
    `SELECT type, id, payload, grant_id, uid, user_code, expires_at, consumed_at
       FROM oidc_payloads
      WHERE type IN ('Session', 'Grant') AND payload->>'accountId' = $1
      ORDER BY type, id`,
    [ownerId],
  );
  return JSON.stringify(rows);
}

/**
 * The names of the cookies the server sets while `fn` runs, for every browser request made in it.
 * Token requests are not made in a browser, so they are not in the list.
 * @param {() => Promise<void>} fn
 */
async function setCookieNames(fn) {
  /** @type {string[]} */
  const names = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const res = await real(input, init);
    for (const c of res.headers.getSetCookie()) names.push(c.split('=')[0]);
    return res;
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return names;
}

/**
 * A cookie-aware POST that is not followed: the status and Location are what the test checks.
 * @param {ReturnType<typeof browser>} b
 * @param {string} url
 * @param {Record<string, string>} data
 * @param {Record<string, string>} [headers]
 */
async function rawPost(b, url, data, headers = {}) {
  return fetch(url, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: b.cookieHeader(url),
      ...headers,
    },
    body: new URLSearchParams(data),
  });
}

/**
 * Rows that can hold tokens for these accounts: codes, access tokens and refresh tokens, by kind.
 * @param {Harness} hh
 * @param {string[]} accountIds
 */
async function tokenRows(hh, accountIds) {
  const { rows } = await hh.pool.query(
    `SELECT type, payload->>'accountId' AS account, count(*)::int AS n FROM oidc_payloads
      WHERE type IN ('AuthorizationCode', 'AccessToken', 'RefreshToken', 'Grant')
        AND payload->>'accountId' = ANY($1::text[])
      GROUP BY type, payload->>'accountId' ORDER BY 1, 2`,
    [accountIds],
  );
  return JSON.stringify(rows);
}

/**
 * The interaction's stored result, or null.
 * @param {Harness} hh
 * @param {string} uid
 */
async function resultOf(hh, uid) {
  const { rows } = await hh.pool.query(
    `SELECT payload->'result' AS result FROM oidc_payloads WHERE type = 'Interaction' AND id = $1`,
    [uid],
  );
  return rows[0]?.result ?? null;
}

/**
 * The owner types the agent's code and approves it in the owner's account pages. Used to put an
 * agent session into a browser the phase-4 way.
 * @param {Harness} hh
 * @param {{ email: string }} owner
 * @param {string} code
 * @param {string} agentId
 */
async function approveAgentCode(hh, owner, code, agentId) {
  const bo = await ownerBrowser(hh, owner.email);
  const { body } = await bo.go(`${hh.issuer}/account/agents/approve`);
  const csrf = /name="csrf" value="([^"]+)"/.exec(body)?.[1] ?? '';
  const first = await bo.post(`${hh.issuer}/account/agents/approve`, { csrf, code });
  const csrf2 = /name="csrf" value="([^"]+)"/.exec(first.body)?.[1] ?? '';
  const hidden = /name="code" value="([^"]+)"/.exec(first.body)?.[1] ?? code;
  await bo.post(`${hh.issuer}/account/agents/approve/confirm`, {
    csrf: csrf2,
    code: hidden,
    agent: agentId,
  });
}

/**
 * @param {Harness} hh
 * @param {{ id: string }} owner
 * @param {string} name
 * @param {string[]} [groups]
 */
const agentOf = (hh, owner, name, groups = ['staff']) =>
  createAgent({ pool: hh.pool, config: hh.config }, owner.id, name, { groups });

/** The interaction uid at the end of an interaction path. */
const uidOf = (/** @type {string | undefined} */ p) =>
  String(p ?? '')
    .split('/')
    .at(-1) ?? '';

/** @param {Harness} hh */
const providerOf = (hh) => ({ getProvider: () => hh.holder.current });

describe('continue as an agent in the owner browser', () => {
  it('a non-first-party client: the tokens are the agent, and the owner session does not change', async () => {
    const owner = await person(h, 'proof.owner@example.org', ['staff']);
    const agent = await createAgent({ pool: h.pool, config: h.config }, owner.id, 'Proof agent', {
      groups: ['staff'],
    });
    const bo = await ownerBrowser(h, owner.email);
    // oidc-provider keeps offline_access only with prompt=consent (as agentLogin does), so the
    // request asks for it that way; the continue page then offers the agents.
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const path = /** @type {string} */ (a.path);
    expect(path, a.page.body).toBeTruthy();

    // The baseline is the owner's state once the continue page is shown: the authorization request
    // itself may record the client in the owner's session (oidc-provider's loadGrant), and that
    // happens before any choice. Nothing after this point may change it.
    const before = {
      rows: await ownerRows(h, owner.id),
      cookie: bo.cookieHeader(`${h.issuer}/account`),
    };
    const agentSessions = await h.pool.query(
      `SELECT count(*)::int AS n FROM oidc_payloads WHERE type = 'Session' AND payload->>'accountId' = $1`,
      [agent.id],
    );
    expect(agentSessions.rows[0].n).toBe(0);

    /** @type {any} */
    let chosen;
    /** @type {any} */
    let done;
    const cookies = await setCookieNames(async () => {
      chosen = await bo.post(`${h.origin}${path}/as-agent`, { agent: agent.id });
      done = await bo.post(`${h.origin}${path}/as-agent`, { agent: agent.id, confirm: '1' });
    });
    expect(chosen.res.status).toBe(200);
    expect(done.finalUrl.startsWith(REDIRECT), done.finalUrl).toBe(true);
    expect(cookies.filter((n) => /^_session(\.sig)?$/.test(n))).toEqual([]);
    expect(await ownerRows(h, owner.id)).toBe(before.rows);
    expect(bo.cookieHeader(`${h.issuer}/account`)).toBe(before.cookie);

    const tokens = await client.authorizationCodeGrant(a.cfg, new URL(done.finalUrl), {
      pkceCodeVerifier: a.verifier,
      expectedState: a.state,
      idTokenExpected: true,
    });
    const idClaims = claimsOf(/** @type {string} */ (tokens.id_token));
    expect(idClaims).toMatchObject({
      sub: agent.id,
      account_type: 'agent',
      agent_owner: { sub: owner.id },
      groups: ['staff'],
    });
    expect(idClaims.email).toBeUndefined();
    expect(tokens.refresh_token).toBeTruthy();

    const info = await client.fetchUserInfo(
      a.cfg,
      tokens.access_token,
      /** @type {string} */ (idClaims.sub),
    );
    expect(info).toMatchObject({ sub: agent.id, account_type: 'agent', groups: ['staff'] });

    const refreshed = await client.refreshTokenGrant(
      a.cfg,
      /** @type {string} */ (tokens.refresh_token),
    );
    expect(claimsOf(/** @type {string} */ (refreshed.id_token))).toMatchObject({
      sub: agent.id,
      groups: ['staff'],
    });

    const refreshRows = await h.pool.query(
      `SELECT payload->>'accountId' AS account FROM oidc_payloads WHERE type = 'RefreshToken'`,
    );
    expect(refreshRows.rows.map((r) => r.account)).toContain(agent.id);
    expect(refreshRows.rows.map((r) => r.account)).not.toContain(owner.id);
    expect(await ownerRows(h, owner.id)).toBe(before.rows);

    // The owner is still signed in: another client gets the owner's own identity, and the account
    // pages open.
    const other = await authorize(h, bo, 'first-app', { prompt: 'none' });
    expect(other.page.finalUrl.startsWith(REDIRECT), other.page.finalUrl).toBe(true);
    const ownerTokens = await client.authorizationCodeGrant(
      other.cfg,
      new URL(other.page.finalUrl),
      { pkceCodeVerifier: other.verifier, expectedState: other.state, idTokenExpected: true },
    );
    expect(claimsOf(/** @type {string} */ (ownerTokens.id_token)).sub).toBe(owner.id);
    const account = await bo.go(`${h.issuer}/account`);
    expect(account.res.status).toBe(200);
    expect(account.finalUrl).toBe(`${h.issuer}/account`);
  });

  it('a first-party client finishes the choice at once, with no consent step', async () => {
    const owner = await person(h, 'first.party@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'First agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'first-app', { prompt: 'consent' });
    const before = await ownerRows(h, owner.id);
    const done = await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id });
    expect(done.finalUrl.startsWith(REDIRECT), done.finalUrl).toBe(true);
    const tokens = await client.authorizationCodeGrant(a.cfg, new URL(done.finalUrl), {
      pkceCodeVerifier: a.verifier,
      expectedState: a.state,
      idTokenExpected: true,
    });
    expect(claimsOf(/** @type {string} */ (tokens.id_token))).toMatchObject({
      sub: agent.id,
      account_type: 'agent',
      groups: ['staff'],
    });
    expect(tokens.refresh_token).toBeTruthy();
    const info = await client.fetchUserInfo(
      a.cfg,
      tokens.access_token,
      /** @type {string} */ (claimsOf(/** @type {string} */ (tokens.id_token)).sub),
    );
    expect(info).toMatchObject({ sub: agent.id, account_type: 'agent' });
    const refreshed = await client.refreshTokenGrant(
      a.cfg,
      /** @type {string} */ (tokens.refresh_token),
    );
    expect(claimsOf(/** @type {string} */ (refreshed.id_token))).toMatchObject({
      sub: agent.id,
      account_type: 'agent',
    });
    // The choice leaves the owner's session and grants as they were at the continue page.
    expect(await ownerRows(h, owner.id)).toBe(before);
  });

  it('a non-first-party agent grant holds only the resource of this request', async () => {
    const owner = await person(h, 'only.requested@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Only requested agent');
    const bo = await ownerBrowser(h, owner.email);
    const resource = `${h.issuer}/mcp`;
    const a = await authorize(h, bo, 'third-app', { scope: 'openid mcp', resource });
    const step = await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id });
    expect(step.res.status).toBe(200);
    const done = await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id, confirm: '1' });
    expect(done.finalUrl.startsWith(REDIRECT), done.finalUrl).toBe(true);
    const { rows } = await h.pool.query(
      `SELECT payload->'resources' AS resources FROM oidc_payloads WHERE type = 'Grant' AND payload->>'accountId' = $1`,
      [agent.id],
    );
    expect(rows.length).toBe(1);
    expect(Object.keys(rows[0].resources ?? {})).toEqual([resource]);
  });

  it('a public client with the mcp scope and the MCP resource: an agent token, a JWT access token and a refresh token', async () => {
    const owner = await person(h, 'mcp.owner@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'MCP agent');
    const bo = await ownerBrowser(h, owner.email);
    const resource = `${h.issuer}/mcp`;
    // mcp keeps its refresh token without prompt=consent, so the agents are offered here.
    const a = await authorize(h, bo, 'mcp-app', { scope: 'openid mcp', resource });
    const posted = await rawPost(bo, `${h.origin}${a.path}/as-agent`, { agent: agent.id });
    expect(posted.status).toBe(200);
    const done = await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id, confirm: '1' });
    expect(done.finalUrl.startsWith(REDIRECT), done.finalUrl).toBe(true);
    const tokens = await client.authorizationCodeGrant(a.cfg, new URL(done.finalUrl), {
      pkceCodeVerifier: a.verifier,
      expectedState: a.state,
      idTokenExpected: true,
    });
    expect(claimsOf(/** @type {string} */ (tokens.id_token)).sub).toBe(agent.id);
    const access = claimsOf(/** @type {string} */ (tokens.access_token));
    expect(access).toMatchObject({ sub: agent.id, account_type: 'agent', aud: resource });
    expect(tokens.refresh_token).toBeTruthy();
    const refreshed = await client.refreshTokenGrant(
      a.cfg,
      /** @type {string} */ (tokens.refresh_token),
    );
    expect(claimsOf(/** @type {string} */ (refreshed.id_token)).sub).toBe(agent.id);
  });

  it('an ordinary sign-in without offline_access or mcp still offers the identity step', async () => {
    const owner = await person(h, 'no.offline@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Offline agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { scope: 'openid email profile' });
    expect(a.page.body).not.toContain('name="agent"');
    const step = await bo.post(`${h.origin}${a.path}/continue`, {});
    expect(step.body).toContain(`name="agent" value="${agent.id}"`);
  });

  it('refuses a client that does not accept agents, even when the owner sends the choice anyway', async () => {
    const owner = await person(h, 'plain.owner@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Plain agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'plain-app', { prompt: 'consent' });
    expect(a.page.body).not.toContain('/as-agent');
    const refused = await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id });
    expect(refused.res.status).toBe(400);
    expect(await resultOf(h, uidOf(a.path))).toBeNull();
  });

  it('refuses everything with the feature off', async () => {
    const owner = await person(off, 'off.owner@example.org', ['staff']);
    // Created with the feature on in this one call only: the server under test has it off.
    const onConfig = { ...off.config, agents: { ...off.config.agents, enabled: true } };
    const agent = await createAgent({ pool: off.pool, config: onConfig }, owner.id, 'Off agent', {
      groups: ['staff'],
    });
    const bo = await ownerBrowser(off, owner.email);
    const a = await authorize(off, bo, 'third-app', { prompt: 'consent' });
    expect(a.page.body).not.toContain('/as-agent');
    const refused = await bo.post(`${off.origin}${a.path}/as-agent`, { agent: agent.id });
    expect(refused.res.status).toBe(400);
    expect(await resultOf(off, uidOf(a.path))).toBeNull();
  });

  it('refuses prompt=login: the owner must sign in again, so no agent choice', async () => {
    const owner = await person(h, 'prompt.login@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Login agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'login consent' });
    const refused = await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id });
    expect(refused.res.status).toBe(400);
    expect(await resultOf(h, uidOf(a.path))).toBeNull();
  });

  it('allows prompt=consent, and the consent is then the agent grant', async () => {
    const owner = await person(h, 'prompt.consent@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Consent agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'first-app', { prompt: 'consent' });
    const done = await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id });
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
    const grants = await h.pool.query(
      `SELECT count(*)::int AS n FROM oidc_payloads WHERE type = 'Grant' AND payload->>'accountId' = $1`,
      [agent.id],
    );
    expect(grants.rows[0].n).toBe(1);
  });

  it("refuses another person's agent and an unknown one with the same answer", async () => {
    const owner = await person(h, 'picker.owner@example.org', ['staff']);
    const other = await person(h, 'other.person@example.org', ['staff']);
    const theirs = await agentOf(h, other, 'Their agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const foreign = await bo.post(`${h.origin}${a.path}/as-agent`, {
      agent: theirs.id,
      confirm: '1',
    });
    const unknown = await bo.post(`${h.origin}${a.path}/as-agent`, {
      agent: crypto.randomUUID(),
      confirm: '1',
    });
    const malformed = await bo.post(`${h.origin}${a.path}/as-agent`, {
      agent: "x' OR 1=1",
      confirm: '1',
    });
    for (const r of [foreign, unknown, malformed]) {
      expect(r.res.status).toBe(400);
      expect(r.body).toContain(t('fi', 'agent_login_unusable_title'));
      expect(r.body).toContain(t('fi', 'continue_as_refused'));
      expect(r.body).not.toContain(t('fi', 'agent_login_unusable_body'));
    }
    expect(foreign.body).toBe(unknown.body);
    expect(await resultOf(h, uidOf(a.path))).toBeNull();
  });

  it('shows the consent step for a non-first-party client and keeps the choice only on Allow', async () => {
    const owner = await person(h, 'consent.step@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Step agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const step = await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id });
    expect(step.res.status).toBe(200);
    expect(step.body).toContain('Step agent');
    expect(step.body).toContain(`${a.path}/confirm/abort`);
    expect(await resultOf(h, uidOf(a.path))).toBeNull();
    // Deny: the existing abort route ends the request with access_denied.
    const denied = await bo.post(`${h.origin}${a.path}/confirm/abort`, {});
    expect(denied.finalUrl).toMatch(/error=access_denied/);
  });

  it('a tampered agent id at the confirm step is refused, and a valid one still goes through', async () => {
    const owner = await person(h, 'tamper.owner@example.org', ['staff']);
    const other = await person(h, 'tamper.other@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Tamper agent');
    const theirs = await agentOf(h, other, 'Tamper other');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id });
    const tampered = await bo.post(`${h.origin}${a.path}/as-agent`, {
      agent: theirs.id,
      confirm: '1',
    });
    expect(tampered.res.status).toBe(400);
    expect(await resultOf(h, uidOf(a.path))).toBeNull();
    const done = await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id, confirm: '1' });
    expect(done.finalUrl.startsWith(REDIRECT)).toBe(true);
    const tokens = await client.authorizationCodeGrant(a.cfg, new URL(done.finalUrl), {
      pkceCodeVerifier: a.verifier,
      expectedState: a.state,
      idTokenExpected: true,
    });
    expect(claimsOf(/** @type {string} */ (tokens.id_token)).sub).toBe(agent.id);
  });

  it('an agent paused between the choice and the resume gets access_denied and no tokens', async () => {
    const owner = await person(h, 'pause.between@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Paused agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'first-app', { prompt: 'consent' });
    const before = await tokenRows(h, [owner.id, agent.id]);
    const posted = await rawPost(bo, `${h.origin}${a.path}/as-agent`, { agent: agent.id });
    expect(posted.status).toBe(303);
    const back = new URL(/** @type {string} */ (posted.headers.get('location')), h.origin).href;
    await pauseAgent({ pool: h.pool, config: h.config, ...providerOf(h) }, owner.id, agent.id);
    const resumed = await bo.go(back);
    expect(resumed.finalUrl).toMatch(/error=access_denied/);
    expect(resumed.finalUrl).not.toContain('code=');
    expect(await tokenRows(h, [owner.id, agent.id])).toBe(before);
  });

  it('the owner disabled between the choice and the resume gets access_denied, while the owner session is still there', async () => {
    const owner = await person(h, 'disable.between@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Disabled-owner agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'first-app', { prompt: 'consent' });
    const posted = await rawPost(bo, `${h.origin}${a.path}/as-agent`, { agent: agent.id });
    const back = new URL(/** @type {string} */ (posted.headers.get('location')), h.origin).href;
    await h.pool.query("UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = $1", [
      owner.id,
    ]);
    const sessions = await h.pool.query(
      `SELECT count(*)::int AS n FROM oidc_payloads WHERE type = 'Session' AND payload->>'accountId' = $1`,
      [owner.id],
    );
    expect(sessions.rows[0].n).toBe(1);
    const resumed = await bo.go(back);
    expect(resumed.finalUrl).toMatch(/error=access_denied/);
    expect(resumed.finalUrl).not.toContain('code=');
    await h.pool.query("UPDATE users SET status = 'active', disabled_at = NULL WHERE id = $1", [
      owner.id,
    ]);
  });

  it('a resume URL that is replayed issues no second code', async () => {
    const owner = await person(h, 'replay.owner@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Replay agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'first-app', { prompt: 'consent' });
    const uid = uidOf(a.path);
    const posted = await rawPost(bo, `${h.origin}${a.path}/as-agent`, { agent: agent.id });
    const back = new URL(/** @type {string} */ (posted.headers.get('location')), h.origin).href;
    const first = await bo.go(back);
    expect(first.finalUrl.startsWith(REDIRECT)).toBe(true);
    const codes = await tokenRows(h, [agent.id]);
    // The same URL again, from the same browser: the resume cookie was cleared by the first use.
    const again = await bo.go(back);
    expect(again.finalUrl.startsWith(REDIRECT)).toBe(false);
    // The same URL with the resume cookie forged from the interaction uid: the interaction is gone.
    const forged = await fetch(back, {
      redirect: 'manual',
      headers: { cookie: `_resume=${uid}` },
    });
    expect(forged.headers.get('location') ?? '').not.toContain('code=');
    expect(await tokenRows(h, [agent.id])).toBe(codes);
  });

  it('records the owner as the actor and touches only the agent last login', async () => {
    const owner = await person(h, 'audit.owner@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Audit agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'first-app', { prompt: 'consent' });
    const ownerLogin = (
      await h.pool.query('SELECT last_login_at FROM users WHERE id = $1', [owner.id])
    ).rows[0].last_login_at;
    await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id });
    const approved = (
      await h.pool.query(
        "SELECT actor_user_id, target_id, details FROM audit_events WHERE action = 'user.agent_login_approved' AND target_id = $1",
        [agent.id],
      )
    ).rows;
    expect(approved).toEqual([
      {
        actor_user_id: owner.id,
        target_id: agent.id,
        details: { client_id: 'first-app', via: 'continue_as' },
      },
    ]);
    const signedIn = (
      await h.pool.query(
        "SELECT actor_user_id FROM audit_events WHERE action = 'signin_agent' AND actor_user_id = $1",
        [agent.id],
      )
    ).rows;
    expect(signedIn.length).toBe(1);
    const agentRow = (
      await h.pool.query('SELECT last_login_at FROM users WHERE id = $1', [agent.id])
    ).rows[0];
    expect(agentRow.last_login_at).not.toBeNull();
    const ownerAfter = (
      await h.pool.query('SELECT last_login_at FROM users WHERE id = $1', [owner.id])
    ).rows[0].last_login_at;
    expect(ownerAfter).toEqual(ownerLogin);
  });

  it('an agent session does not get the choice on its continue page', async () => {
    const owner = await person(h, 'agent.session@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Session agent');
    // The agent signs in through its own browser (phase 4), so the browser holds an agent session.
    const ba = browser('fi');
    const started = await authorize(h, ba, 'first-app');
    const page = await ba.post(`${h.origin}${started.path}/agent`, {});
    const code = /class="agent-login-code"[^>]*>([^<]+)</.exec(page.body)?.[1];
    expect(code).toBeTruthy();
    await approveAgentCode(h, owner, /** @type {string} */ (code), agent.id);
    const signedIn = await ba.go(`${h.origin}${started.path}/agent`);
    expect(signedIn.finalUrl.startsWith(REDIRECT)).toBe(true);
    const next = await authorize(h, ba, 'third-app', { prompt: 'consent' });
    expect(next.page.body).not.toContain('/as-agent');
  });

  it('refuses a choice sent from another site', async () => {
    const owner = await person(h, 'cross.site@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Cross agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const url = `${h.origin}${a.path}/as-agent`;
    const bySite = await rawPost(
      bo,
      url,
      { agent: agent.id, confirm: '1' },
      {
        'sec-fetch-site': 'cross-site',
      },
    );
    expect(bySite.status).toBe(403);
    const byOrigin = await rawPost(
      bo,
      url,
      { agent: agent.id, confirm: '1' },
      {
        origin: 'https://evil.example',
      },
    );
    expect(byOrigin.status).toBe(403);
    expect(await resultOf(h, uidOf(a.path))).toBeNull();
  });

  it('owner sign-out keeps the agent refresh token, and pausing the agent or disabling the owner ends it', async () => {
    const owner = await person(h, 'lifetime.owner@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Lifetime agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const done = await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id, confirm: '1' });
    const tokens = await client.authorizationCodeGrant(a.cfg, new URL(done.finalUrl), {
      pkceCodeVerifier: a.verifier,
      expectedState: a.state,
      idTokenExpected: true,
    });
    const refreshToken = /** @type {string} */ (tokens.refresh_token);

    // The owner signs out of the account pages: the owner's own sessions end.
    const csrf =
      /name="csrf" value="([^"]+)"/.exec((await bo.go(`${h.issuer}/account/agents`)).body)?.[1] ??
      '';
    await bo.post(`${h.issuer}/account/logout`, { csrf });
    const ownerGone = await h.pool.query(
      `SELECT count(*)::int AS n FROM oidc_payloads WHERE type = 'Session' AND payload->>'accountId' = $1`,
      [owner.id],
    );
    expect(ownerGone.rows[0].n).toBe(0);
    const stillWorks = await client.refreshTokenGrant(a.cfg, refreshToken);
    expect(claimsOf(/** @type {string} */ (stillWorks.id_token)).sub).toBe(agent.id);

    await pauseAgent({ pool: h.pool, config: h.config, ...providerOf(h) }, owner.id, agent.id);
    await expect(
      client.refreshTokenGrant(a.cfg, /** @type {string} */ (stillWorks.refresh_token)),
    ).rejects.toThrow();

    // Disabling the owner also ends a second agent's refresh token, without changing the agent.
    const second = await agentOf(h, owner, 'Second agent');
    const bo2 = await ownerBrowser(h, owner.email);
    const b = await authorize(h, bo2, 'third-app', { prompt: 'consent' });
    const done2 = await bo2.post(`${h.origin}${b.path}/as-agent`, {
      agent: second.id,
      confirm: '1',
    });
    const tokens2 = await client.authorizationCodeGrant(b.cfg, new URL(done2.finalUrl), {
      pkceCodeVerifier: b.verifier,
      expectedState: b.state,
      idTokenExpected: true,
    });
    await h.pool.query("UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = $1", [
      owner.id,
    ]);
    await expect(
      client.refreshTokenGrant(b.cfg, /** @type {string} */ (tokens2.refresh_token)),
    ).rejects.toThrow();
    await h.pool.query("UPDATE users SET status = 'active', disabled_at = NULL WHERE id = $1", [
      owner.id,
    ]);
  });
});

describe('the identity step lists the owner agents', () => {
  // The continue page no longer lists agents; "Continue as" leads to the identity step.
  /** @param {any} bo @param {any} a */
  const identityOf = async (bo, a) => {
    expect(a.page.body).not.toContain('name="agent"');
    return bo.post(`${h.origin}${a.path}/continue`, {});
  };

  it("lists the owner's usable agents, escaped, and hides the code button", async () => {
    const owner = await person(h, 'box.owner@example.org', ['staff']);
    const one = await agentOf(h, owner, 'Kalenteri <b>agentti</b>');
    const two = await agentOf(h, owner, 'Second agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const step = await identityOf(bo, a);
    expect(step.body).toContain('/self"');
    expect(step.body).toContain(`name="agent" value="${one.id}"`);
    expect(step.body).toContain(`name="agent" value="${two.id}"`);
    expect(step.body).toContain('Kalenteri &#60;b&#62;agentti&#60;/b&#62;');
    expect(step.body).not.toContain('<b>agentti');
    expect(step.body).toContain('overflow-wrap:anywhere');
  });

  it('without a usable agent there is no identity step: the sign-in goes on to consent', async () => {
    const owner = await person(h, 'nobox.owner@example.org', ['staff']);
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const step = await identityOf(bo, a);
    expect(step.body).not.toContain('/self"');
    expect(step.body).toContain('/confirm"');
  });

  it('does not offer a paused agent', async () => {
    const owner = await person(h, 'paused.box@example.org', ['staff']);
    const live = await agentOf(h, owner, 'Live agent');
    const paused = await agentOf(h, owner, 'Paused one');
    await pauseAgent({ pool: h.pool, config: h.config, ...providerOf(h) }, owner.id, paused.id);
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const step = await identityOf(bo, a);
    expect(step.body).toContain(`value="${live.id}"`);
    expect(step.body).not.toContain(`value="${paused.id}"`);
  });

  it('the consent step names the agent and carries the confirm field', async () => {
    const owner = await person(h, 'consent.text@example.org', ['staff']);
    const agent = await agentOf(h, owner, 'Named agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const step = await bo.post(`${h.origin}${a.path}/as-agent`, { agent: agent.id });
    expect(step.body).toContain(t('fi', 'continue_as_consent_body', { agent: 'Named agent' }));
    expect(step.body).toContain('name="confirm" value="1"');
    expect(step.body).toContain(`name="agent" value="${agent.id}"`);
  });
});

describe('the choice of an agent is limited per IP', () => {
  it('answers 429 once the limit is used up, and refuses before any check', async () => {
    const lim = await startTunnus({
      schema: 'tunnus_continue_as_limit',
      env: {
        AGENTS_ENABLED: 'true',
        RATE_LIMIT_IP_PER_HOUR: '1000',
        RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE: '3',
      },
      clients: CLIENTS,
    });
    try {
      const owner = await person(lim, 'limit.owner@example.org', ['staff']);
      const bo = await ownerBrowser(lim, owner.email);
      const a = await authorize(lim, bo, 'third-app', { prompt: 'consent' });
      const statuses = [];
      for (let i = 0; i < 4; i++) {
        const res = await rawPost(bo, `${lim.origin}${a.path}/as-agent`, {
          agent: crypto.randomUUID(),
        });
        statuses.push(res.status);
      }
      expect(statuses).toEqual([400, 400, 400, 429]);
    } finally {
      await lim.close();
    }
  });
});

describe('continue as an agent from a metadata-document client (CIMD)', () => {
  const MCP_RESOURCE = 'https://mcp.example.org/mcp';
  const OPS_RESOURCE = 'https://ops.example.org/mcp';
  // oidc-provider fetches a metadata document only over https, so the document is answered by a
  // stub of fetch here; every other request goes to the real network stack (the test browser).
  const docUrl = 'https://cimd.example.net/client.json';
  const doc = {
    client_id: docUrl,
    client_name: 'Metadata client',
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  };
  /** @type {Harness} */
  let c;
  /** @type {typeof fetch} */
  let realFetch;

  beforeAll(async () => {
    c = await startTunnus({
      schema: 'tunnus_continue_as_cimd',
      env: {
        AGENTS_ENABLED: 'true',
        MCP_OAUTH_ENABLED: 'true',
        MCP_RESOURCE_URL: MCP_RESOURCE,
        MCP_RESOURCE_URLS: OPS_RESOURCE,
        AGENT_RESOURCE_URLS: MCP_RESOURCE,
        RATE_LIMIT_IP_PER_HOUR: '1000',
        RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE: '1000',
      },
      clients: CLIENTS,
    });
    realFetch = globalThis.fetch;
    globalThis.fetch = /** @type {typeof fetch} */ (
      async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === docUrl) {
          return new Response(JSON.stringify(doc), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return realFetch(input, init);
      }
    );
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await c?.close();
  });

  it('a resource in AGENT_RESOURCE_URLS, scope mcp: the agent is chosen and the token is the agent', async () => {
    const owner = await person(c, 'cimd.owner@example.org', ['staff']);
    const agent = await agentOf(c, owner, 'CIMD agent');
    const bo = await ownerBrowser(c, owner.email);
    const a = await authorize(c, bo, docUrl, { scope: 'openid mcp', resource: MCP_RESOURCE });
    // The resume after "Continue as" shows the identity step under its own interaction id.
    const identity = await bo.post(`${c.origin}${a.path}/continue`, {});
    const at = /** @type {string} */ (c.interactionPath(identity.body));
    expect(identity.body).toContain('CIMD agent');
    expect(identity.body).toContain(`value="${agent.id}"`);

    const step = await bo.post(`${c.origin}${at}/as-agent`, { agent: agent.id });
    expect(step.res.status).toBe(200);
    expect(step.body).toContain(`<h2>${t('fi', 'continue_as_consent_title')}</h2>`);
    const done = await bo.post(`${c.origin}${at}/as-agent`, {
      agent: agent.id,
      confirm: '1',
    });
    expect(done.finalUrl.startsWith(REDIRECT), done.finalUrl).toBe(true);

    const tokens = await client.authorizationCodeGrant(a.cfg, new URL(done.finalUrl), {
      pkceCodeVerifier: a.verifier,
      expectedState: a.state,
      idTokenExpected: true,
    });
    expect(claimsOf(/** @type {string} */ (tokens.id_token))).toMatchObject({
      sub: agent.id,
      account_type: 'agent',
    });
    expect(claimsOf(/** @type {string} */ (tokens.access_token))).toMatchObject({
      sub: agent.id,
      account_type: 'agent',
      aud: MCP_RESOURCE,
    });
  });

  it('a resource that is not in AGENT_RESOURCE_URLS: no agent box, and a forged choice is refused', async () => {
    const owner = await person(c, 'cimd.refused@example.org', ['staff']);
    const agent = await agentOf(c, owner, 'Refused CIMD agent');
    const bo = await ownerBrowser(c, owner.email);
    const a = await authorize(c, bo, docUrl, { scope: 'openid mcp', resource: OPS_RESOURCE });
    expect(a.path, a.page.body).toBeTruthy();
    expect(a.page.body).not.toContain('name="agent"');
    expect(a.page.body).not.toContain(`value="${agent.id}"`);

    const forged = await rawPost(bo, `${c.origin}${a.path}/as-agent`, { agent: agent.id });
    expect(forged.status).toBe(400);
    const forgedConfirm = await bo.post(`${c.origin}${a.path}/as-agent`, {
      agent: agent.id,
      confirm: '1',
    });
    expect(forgedConfirm.res.status).toBe(400);
    expect(forgedConfirm.body).toContain(t('fi', 'continue_as_refused'));
    expect(await resultOf(c, uidOf(a.path))).toBeNull();
  });
});

describe('the identity step: the person or an agent', () => {
  it('"All my own rights" finishes the sign-in as the person, with no loop', async () => {
    const owner = await person(h, 'self.choice@example.org', ['staff']);
    await agentOf(h, owner, 'Self choice agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const identity = await bo.post(`${h.origin}${a.path}/continue`, {});
    const at = /** @type {string} */ (h.interactionPath(identity.body));
    const consent = await bo.post(`${h.origin}${at}/self`, {});
    expect(consent.body).toContain('/confirm"');
    const done = await bo.post(
      `${h.origin}${/** @type {string} */ (h.interactionPath(consent.body))}/confirm`,
      {},
    );
    expect(done.finalUrl.startsWith(REDIRECT), done.finalUrl).toBe(true);
    const tokens = await client.authorizationCodeGrant(a.cfg, new URL(done.finalUrl), {
      pkceCodeVerifier: a.verifier,
      expectedState: a.state,
      idTokenExpected: true,
    });
    const idClaims = claimsOf(/** @type {string} */ (tokens.id_token));
    expect(idClaims.sub).toBe(owner.id);
    expect(idClaims.account_type).toBeUndefined();
  });

  it('a client that does not accept agents gets no identity step', async () => {
    const owner = await person(h, 'plain.identity@example.org', ['staff']);
    await agentOf(h, owner, 'Plain identity agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'plain-app', { prompt: 'consent' });
    const step = await bo.post(`${h.origin}${a.path}/continue`, {});
    expect(step.body).not.toContain('/self"');
  });
});

describe('the identity step after a fresh sign-in', () => {
  for (const cid of ['first-app', 'third-app']) {
    it(`${cid}: an emailed code, then an agent without mcp gets tokens; the owner's rows stay`, async () => {
      const owner = await person(h, `fresh.${cid}@example.org`, ['staff']);
      const agent = await agentOf(h, owner, 'Fresh agent');
      const b = browser('en');
      const a = await authorize(h, b, cid, { scope: 'openid email profile' });
      const mails = h.mails.length;
      await b.post(`${h.origin}${a.path}/email`, { email: owner.email });
      await vi.waitFor(() => expect(h.mails.length).toBeGreaterThan(mails));
      const codePage = await b.post(`${h.origin}${a.path}/code`, {
        code: /** @type {any} */ (h.mails.at(-1)).code,
      });
      expect(codePage.body).toContain('/self"');
      expect(codePage.body).toContain(`value="${agent.id}"`);
      // The baseline is the owner's rows at the identity step: the sign-in itself wrote them.
      const before = await ownerRows(h, owner.id);

      const at = /** @type {string} */ (h.interactionPath(codePage.body));
      let done = await b.post(`${h.origin}${at}/as-agent`, { agent: agent.id });
      if (cid === 'third-app') {
        done = await b.post(`${h.origin}${at}/as-agent`, { agent: agent.id, confirm: '1' });
      }
      expect(done.finalUrl.startsWith(REDIRECT), done.finalUrl).toBe(true);
      const tokens = await client.authorizationCodeGrant(a.cfg, new URL(done.finalUrl), {
        pkceCodeVerifier: a.verifier,
        expectedState: a.state,
        idTokenExpected: true,
      });
      expect(claimsOf(/** @type {string} */ (tokens.id_token)).sub).toBe(agent.id);
      expect(tokens.refresh_token).toBeUndefined();
      expect(await client.fetchUserInfo(a.cfg, tokens.access_token, agent.id)).toMatchObject({
        sub: agent.id,
        account_type: 'agent',
      });
      expect(await ownerRows(h, owner.id)).toBe(before);
    });
  }

  it("the identity page names the person and shows the group's description when set", async () => {
    const owner = await person(h, 'named.identity@example.org', ['staff']);
    await h.pool.query("UPDATE groups SET description = 'Office staff' WHERE name = 'staff'");
    await agentOf(h, owner, 'Described agent');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const step = await bo.post(`${h.origin}${a.path}/continue`, {});
    expect(step.body).toContain(t('fi', 'identity_me', { name: 'named.identity' }));
    expect(step.body).toContain(t('fi', 'identity_agents_title'));
    expect(step.body).toContain('Office staff');
    expect(step.body).not.toMatch(/>staff</);
  });
});

describe('"Create a new agent" from the identity step', () => {
  it('the link opens the account form, and creating the agent returns to the same step', async () => {
    const owner = await person(h, 'create.from.step@example.org', ['staff']);
    await agentOf(h, owner, 'Existing from step');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const identity = await bo.post(`${h.origin}${a.path}/continue`, {});
    const at = /** @type {string} */ (h.interactionPath(identity.body));
    expect(identity.body).toContain(`${at}/create-agent"`);

    const form = await bo.go(`${h.origin}${at}/create-agent`);
    expect(form.finalUrl).toContain('/account/agents');
    const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)?.[1];
    expect(csrf).toBeTruthy();

    const back = await bo.post(`${h.issuer}/account/agents`, {
      csrf: /** @type {string} */ (csrf),
      name: 'Made from the step',
    });
    expect(back.finalUrl).toContain(`/interaction/${at.split('/').pop()}`);
    expect(back.body).toContain('Made from the step');
    expect(back.body).toContain('/self"');
  });
});

/**
 * Sign the browser in to the account pages as `email` (a new code, so the sign-in is fresh).
 * @param {any} hh
 * @param {ReturnType<typeof browser>} b
 * @param {string} email
 */
async function signIntoAccount(hh, b, email) {
  const before = hh.mails.length;
  await b.post(`${hh.issuer}/account/login`, { email });
  await vi.waitFor(() => expect(hh.mails.length).toBeGreaterThan(before));
  await b.post(`${hh.issuer}/account/login/code`, {
    code: /** @type {any} */ (hh.mails.at(-1)).code,
  });
}

describe('"Create a new agent": the sign-in must match the account', () => {
  it('an account of another person gets the agent, and the sign-in is not continued', async () => {
    const owner = await person(h, 'gap.owner@example.org', ['staff']);
    await agentOf(h, owner, 'Owner has one already');
    const other = await person(h, 'gap.other@example.org', ['staff']);
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const identity = await bo.post(`${h.origin}${a.path}/continue`, {});
    const at = /** @type {string} */ (h.interactionPath(identity.body));
    const form = await bo.go(`${h.origin}${at}/create-agent`);
    expect(form.finalUrl).toContain('/account/agents');

    // The same browser now holds another person's account session.
    await signIntoAccount(h, bo, other.email);
    const list = await bo.go(`${h.issuer}/account/agents`);
    const csrf = /name="csrf" value="([^"]+)"/.exec(list.body)?.[1];
    const made = await bo.post(`${h.issuer}/account/agents`, {
      csrf: /** @type {string} */ (csrf),
      name: 'Wrong person agent',
    });
    expect(made.finalUrl).not.toContain('/interaction/');
    expect(made.finalUrl).toContain('notice=agents_notice_other_sign_in');
    const mine = await h.pool.query(
      "SELECT count(*)::int AS n FROM users WHERE owner_user_id = $1 AND display_name = 'Wrong person agent'",
      [other.id],
    );
    expect(mine.rows[0].n).toBe(1);
  });

  it('a sign-in that has already finished goes to the new agent with a line, not to a dead link', async () => {
    const owner = await person(h, 'gap.finished@example.org', ['staff']);
    await agentOf(h, owner, 'Already here');
    const bo = await ownerBrowser(h, owner.email);
    const a = await authorize(h, bo, 'third-app', { prompt: 'consent' });
    const identity = await bo.post(`${h.origin}${a.path}/continue`, {});
    const at = /** @type {string} */ (h.interactionPath(identity.body));
    await bo.go(`${h.origin}${at}/create-agent`);
    // The person chooses their own rights first, so the identity step is finished.
    const consent = await bo.post(`${h.origin}${at}/self`, {});
    expect(consent.body).toContain('/confirm"');
    const list = await bo.go(`${h.issuer}/account/agents`);
    const csrf = /name="csrf" value="([^"]+)"/.exec(list.body)?.[1];
    const made = await bo.post(`${h.issuer}/account/agents`, {
      csrf: /** @type {string} */ (csrf),
      name: 'Made after the sign-in',
    });
    expect(made.finalUrl).not.toContain('/interaction/');
    expect(made.finalUrl).toContain('notice=agents_notice_sign_in_ended');
    expect(made.res.status).toBeLessThan(400);
  });

  it('the verify block of the agent list returns to the list after the code', async () => {
    const owner = await person(h, 'gap.verify@example.org', ['staff']);
    const bo = await ownerBrowser(h, owner.email);
    const list = await bo.go(`${h.issuer}/account/agents`);
    const csrf = /name="csrf" value="([^"]+)"/.exec(list.body)?.[1];
    const before = h.mails.length;
    const askFor = await bo.post(`${h.issuer}/account/verify`, {
      csrf: /** @type {string} */ (csrf),
      next: 'agents',
    });
    expect(askFor.body).toContain('/account/verify/code');
    await vi.waitFor(() => expect(h.mails.length).toBeGreaterThan(before));
    const done = await bo.post(`${h.issuer}/account/verify/code`, {
      code: /** @type {any} */ (h.mails.at(-1)).code,
    });
    expect(done.finalUrl.endsWith('/account/agents')).toBe(true);
  });
});
