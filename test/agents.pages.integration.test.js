import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createUser } from '../src/accounts.js';
import { createAgent } from '../src/agents.js';
import { createAccountRouter } from '../src/web/account.js';
import { LOCALES, t as tr } from '../src/i18n.js';
import { deriveSubkey, encryptWithKey } from '../src/oidc/keys.js';
import { browser, startTunnus } from './helpers/harness.js';

/**
 * The owner's agent pages (docs/agent-accounts-plan.md, phase 3): forms with CSRF and Origin,
 * the feature flag, the owner-group rule, and the agent-session refusal on every /account POST.
 */

const DAY = 86_400_000;
const FORM = 'application/x-www-form-urlencoded';
const UNUSED_UUID = '00000000-0000-4000-8000-000000000000';

/** @typedef {Awaited<ReturnType<typeof startTunnus>>} Harness */

/** @type {Harness} */
let t;
/** @type {Harness} */
let off;
/** @type {Harness} */
let gated;

beforeAll(async () => {
  t = await startTunnus({
    schema: 'tunnus_agent_pages_test',
    env: { AGENTS_ENABLED: 'true', AGENT_DEFAULT_DAYS: '90', AGENT_MAX_PER_OWNER: '3' },
  });
  off = await startTunnus({ schema: 'tunnus_agent_pages_off_test' });
  gated = await startTunnus({
    schema: 'tunnus_agent_pages_gated_test',
    env: { AGENTS_ENABLED: 'true', AGENT_OWNER_GROUPS: 'editors' },
  });
});
afterAll(async () => {
  await t?.close();
  await off?.close();
  await gated?.close();
});

/** The account path prefix (the issuer's path, e.g. `/id`). */
const base = (/** @type {Harness} */ h) => new URL(h.issuer).pathname;

/**
 * A person with the given groups. Groups are created when missing.
 * @param {Harness} h
 * @param {string} email
 * @param {string[]} [groups]
 */
async function person(h, email, groups = []) {
  const id = await createUser(h.pool, email, [], email.split('@')[0]);
  for (const name of groups) await addToGroup(h, id, name);
  return { id, email };
}

/** @param {Harness} h @param {string} userId @param {string} name */
async function addToGroup(h, userId, name) {
  await h.pool.query('INSERT INTO groups (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name]);
  await h.pool.query(
    `INSERT INTO user_groups (user_id, group_id) SELECT $1, id FROM groups WHERE name = $2
     ON CONFLICT DO NOTHING`,
    [userId, name],
  );
}

/** @param {Harness} h @param {string} userId @param {string} name */
async function removeFromGroup(h, userId, name) {
  await h.pool.query(
    'DELETE FROM user_groups WHERE user_id = $1 AND group_id = (SELECT id FROM groups WHERE name = $2)',
    [userId, name],
  );
}

/** @param {Harness} h @param {string} name */
async function groupId(h, name) {
  return Number((await h.pool.query('SELECT id FROM groups WHERE name = $1', [name])).rows[0].id);
}

/**
 * Signs a person in to /account with the code sent by mail. The sign-in also verifies the email,
 * so the owner's pages are fresh.
 * @param {Harness} h
 * @param {{ email: string }} who
 * @param {string} [lang]
 */
async function signIn(h, who, lang = 'en') {
  const b = browser(lang);
  const before = h.mails.length;
  await b.post(`${h.issuer}/account/login`, { email: who.email });
  await vi.waitFor(() => expect(h.mails.length).toBeGreaterThan(before));
  await b.post(`${h.issuer}/account/login/code`, {
    code: /** @type {any} */ (h.mails.at(-1)).code,
  });
  return b;
}

/**
 * The CSRF token of a page the browser can see.
 * @param {Harness} h
 * @param {ReturnType<typeof browser>} b
 * @param {string} [path]
 */
async function csrfOf(h, b, path = '/account/agents') {
  // A page without any form (a refused owner's list) still carries the account's own token.
  for (const page of [path, '/account']) {
    const { body } = await b.go(`${h.issuer}${page}`);
    const match = /name="csrf" value="([^"]+)"/.exec(body);
    if (match) return match[1];
  }
  throw new Error(`no csrf token on ${path}`);
}

/**
 * A form POST as a browser sends it. The Origin header is the issuer's unless `origin` says
 * otherwise; `null` sends none.
 * @param {Harness} h
 * @param {ReturnType<typeof browser>} b
 * @param {string} path
 * @param {Record<string, string | string[]>} data
 * @param {{ origin?: string | null, headers?: Record<string, string> }} [options]
 */
function postAs(h, b, path, data, { origin = h.origin, headers: extra = {} } = {}) {
  /** @type {Record<string, string>} */
  const headers = { 'content-type': FORM, ...extra };
  if (origin) headers.origin = origin;
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(data)) {
    for (const v of Array.isArray(value) ? value : [value]) body.append(key, v);
  }
  return b.go(`${h.issuer}${path}`, { method: 'POST', headers, body });
}

/**
 * A form POST with the CSRF token of the browser's current session.
 * @param {Harness} h
 * @param {ReturnType<typeof browser>} b
 * @param {string} path
 * @param {Record<string, string | string[]>} [data]
 */
async function act(h, b, path, data = {}) {
  const csrf = await csrfOf(h, b);
  return postAs(h, b, path, { csrf, ...data });
}

/** @param {Harness} h @param {string} agentId */
const agentRow = async (h, agentId) =>
  (
    await h.pool.query(
      'SELECT display_name, status, admin_locked, disables_at, owner_user_id FROM users WHERE id = $1',
      [agentId],
    )
  ).rows[0];

/** @param {Harness} h @param {string} agentId */
const agentGroupNames = async (h, agentId) =>
  (
    await h.pool.query(
      'SELECT g.name FROM agent_groups ag JOIN groups g ON g.id = ag.group_id WHERE ag.agent_id = $1 ORDER BY g.name',
      [agentId],
    )
  ).rows.map((r) => r.name);

/** @param {Harness} h @param {string} actorId @param {string} [action] */
const auditFor = async (h, actorId, action) =>
  (
    await h.pool.query(
      `SELECT action, target_id, details FROM audit_events
        WHERE actor_user_id = $1 ${action ? 'AND action = $2' : ''} ORDER BY id`,
      action ? [actorId, action] : [actorId],
    )
  ).rows;

/** @param {Harness} h @param {string} ownerId */
const agentCount = async (h, ownerId) =>
  (
    await h.pool.query(
      `SELECT count(*)::int AS n FROM users WHERE owner_user_id = $1 AND account_type = 'agent'`,
      [ownerId],
    )
  ).rows[0].n;

/**
 * Every route of the account router, from the router itself, so a new route is covered without a
 * list to maintain.
 * @param {Harness} h
 * @returns {{ method: string, path: string }[]}
 */
function routesOf(h) {
  const router = createAccountRouter({
    config: h.config,
    pool: h.pool,
    getProvider: () => h.holder.current,
    mailer: /** @type {any} */ ({}),
  });
  /** @type {{ method: string, path: string }[]} */
  const out = [];
  for (const layer of /** @type {any} */ (router).stack) {
    const route = layer.route;
    if (!route) continue;
    for (const method of Object.keys(route.methods))
      out.push({ method: method.toUpperCase(), path: route.path });
  }
  return out;
}

/**
 * The cookie an agent's own session would carry (sealed the way the account cookie is).
 * @param {Harness} h
 * @param {string} userId
 */
function agentSessionCookie(h, userId) {
  const data = { userId, sid: 'agent-session', exp: Date.now() + 60 * 60 * 1000 };
  const sealed = encryptWithKey(
    JSON.stringify(data),
    deriveSubkey(h.config.keyEncryptionSecret, 'account-session'),
  );
  return `tunnus_account=${encodeURIComponent(sealed)}`;
}

/** @param {string} path @param {string} id */
const withId = (path, id) => path.replace(':id', id);

/** The final URL after redirects, as a query value. */
const queryOf = (/** @type {{ finalUrl: string }} */ res) => new URL(res.finalUrl).searchParams;

describe('feature off: every agent route answers 404', () => {
  it('answers 404 for pages and forms, and the account page has no agents section', async () => {
    const owner = await person(off, 'off.owner@example.org');
    const b = await signIn(off, owner);
    const { body } = await b.go(`${off.issuer}/account`);
    expect(body).not.toContain(`${base(off)}/account/agents"`);

    const agentRoutes = routesOf(off).filter((r) => r.path.startsWith('/account/agents'));
    expect(agentRoutes.length).toBeGreaterThan(5);
    for (const { method, path } of agentRoutes) {
      const res = await fetch(`${off.issuer}${withId(path, UNUSED_UUID)}`, {
        method,
        headers:
          method === 'GET'
            ? { cookie: b.cookieHeader(off.issuer) }
            : { cookie: b.cookieHeader(off.issuer), 'content-type': FORM, origin: off.origin },
        body: method === 'GET' ? undefined : 'csrf=not-checked&name=x&confirm=yes',
        redirect: 'manual',
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });
});

describe('owner pages', () => {
  /** @type {{ id: string, email: string }} */
  let owner;
  /** @type {ReturnType<typeof browser>} */
  let b;
  /** @type {string} */
  let calendarAgent;

  beforeAll(async () => {
    owner = await person(t, 'anna@example.org', ['staff', 'editors', 'calendar']);
    b = await signIn(t, owner);
  });

  it('shows the agents section on the account page, with a link to the agents page', async () => {
    const { body } = await b.go(`${t.issuer}/account`);
    expect(body).toContain('Agents');
    expect(body).toContain(`${base(t)}/account/agents"`);
    expect(body).toContain('No agents yet.');
  });

  it('shows the create form with no group ticked, and the groups the owner holds', async () => {
    const { body } = await b.go(`${t.issuer}/account/agents`);
    expect(body).toContain(`action="${base(t)}/account/agents"`);
    expect(body).toContain(`value="${await groupId(t, 'calendar')}"`);
    expect(body).not.toContain(' checked');
    expect(body).toContain('The agent gets only the groups you choose');
  });

  it('creates an agent with the ticked groups and lands on the new agent page', async () => {
    const res = await act(t, b, `/account/agents`, {
      name: 'Calendar helper',
      groups: [String(await groupId(t, 'calendar'))],
    });
    const match = /\/account\/agents\/([0-9a-f-]{36})/.exec(res.finalUrl);
    expect(match, res.finalUrl).not.toBeNull();
    calendarAgent = /** @type {string} */ (match?.[1]);
    expect(res.body).toContain('Agent created.');
    expect(res.body).toContain('Calendar helper');
    expect(await agentGroupNames(t, calendarAgent)).toEqual(['calendar']);
    expect((await agentRow(t, calendarAgent)).owner_user_id).toBe(owner.id);
    const audit = await auditFor(t, owner.id, 'user.agent_created');
    expect(audit).toEqual([
      expect.objectContaining({ target_id: calendarAgent, details: { groups: ['calendar'] } }),
    ]);
  });

  it('creates an agent with no groups when none are ticked', async () => {
    const res = await act(t, b, `/account/agents`, { name: 'Research assistant' });
    const id = /\/account\/agents\/([0-9a-f-]{36})/.exec(res.finalUrl)?.[1] ?? '';
    expect(id).not.toBe('');
    expect(await agentGroupNames(t, id)).toEqual([]);
  });

  it('lists the agents with their state, expiry date and groups', async () => {
    const { body } = await b.go(`${t.issuer}/account/agents`);
    expect(body).toContain('Calendar helper');
    expect(body).toContain('Research assistant');
    expect(body).toContain('Active');
    expect(body).toContain('calendar');
  });

  it('refuses a group the owner does not hold, including a forged id', async () => {
    const other = await person(t, 'other.holder@example.org', ['secret']);
    const secret = await groupId(t, 'secret');
    const before = await agentCount(t, owner.id);
    const forged = await act(t, b, `/account/agents`, {
      name: 'Forged',
      groups: [String(secret)],
    });
    expect(queryOf(forged).get('error')).toBe('agents_err_group_not_held');
    const forgedText = await act(t, b, `/account/agents`, {
      name: 'Forged',
      groups: ['not-a-number'],
    });
    expect(queryOf(forgedText).get('error')).toBe('agents_err_group_not_held');
    expect(await agentCount(t, owner.id)).toBe(before);
    expect(other.id).toBeTruthy();
  });

  it('renames an agent, and escapes HTML in names on every page', async () => {
    const res = await act(t, b, `/account/agents/${calendarAgent}/rename`, {
      name: '<b>Eve</b>',
    });
    expect(queryOf(res).get('notice')).toBe('agents_notice_renamed');
    expect((await agentRow(t, calendarAgent)).display_name).toBe('<b>Eve</b>');
    const list = await b.go(`${t.issuer}/account/agents`);
    expect(list.body).not.toContain('<b>Eve</b>');
    expect(list.body).toContain('&#60;b&#62;Eve&#60;/b&#62;');
    const edit = await b.go(`${t.issuer}/account/agents/${calendarAgent}`);
    expect(edit.body).not.toContain('<b>Eve</b>');
    expect(edit.body).toContain('&#60;b&#62;Eve&#60;/b&#62;');
    await act(t, b, `/account/agents/${calendarAgent}/rename`, {
      name: 'Calendar helper',
    });
    expect(await auditFor(t, owner.id, 'user.agent_renamed')).toHaveLength(2);
  });

  it('changes groups: adds and removes, and records the group names', async () => {
    const res = await act(t, b, `/account/agents/${calendarAgent}/groups`, {
      groups: [String(await groupId(t, 'editors'))],
    });
    expect(queryOf(res).get('notice')).toBe('agents_notice_groups');
    expect(await agentGroupNames(t, calendarAgent)).toEqual(['editors']);
    const [change] = await auditFor(t, owner.id, 'user.agent_groups_changed');
    expect(change.details).toEqual({ added: ['editors'], removed: ['calendar'] });
  });

  it('refuses a forged group id on a change, and leaves the groups as they were', async () => {
    const res = await act(t, b, `/account/agents/${calendarAgent}/groups`, {
      groups: ['999999999'],
    });
    expect(queryOf(res).get('error')).toBe('agents_err_group_not_held');
    expect(await agentGroupNames(t, calendarAgent)).toEqual(['editors']);
  });

  it('notes a picked group the owner no longer holds, and drops it when saved', async () => {
    await act(t, b, `/account/agents/${calendarAgent}/groups`, {
      groups: [String(await groupId(t, 'calendar')), String(await groupId(t, 'editors'))],
    });
    await removeFromGroup(t, owner.id, 'calendar');
    const page = await b.go(`${t.issuer}/account/agents/${calendarAgent}`);
    expect(page.body).toContain('Chosen earlier, but not in effect');
    expect(page.body).toContain('calendar');
    await act(t, b, `/account/agents/${calendarAgent}/groups`, {
      groups: [String(await groupId(t, 'editors'))],
    });
    expect(await agentGroupNames(t, calendarAgent)).toEqual(['editors']);
    await addToGroup(t, owner.id, 'calendar');
  });

  it('pauses and resumes an agent, recording both', async () => {
    const paused = await act(t, b, `/account/agents/${calendarAgent}/pause`);
    expect(queryOf(paused).get('notice')).toBe('agents_notice_paused');
    expect((await agentRow(t, calendarAgent)).status).toBe('disabled');
    const page = await b.go(`${t.issuer}/account/agents/${calendarAgent}`);
    expect(page.body).toContain('Paused');
    expect(page.body).toContain(`${base(t)}/account/agents/${calendarAgent}/resume"`);

    const resumed = await act(t, b, `/account/agents/${calendarAgent}/resume`);
    expect(queryOf(resumed).get('notice')).toBe('agents_notice_resumed');
    expect((await agentRow(t, calendarAgent)).status).toBe('active');
    expect(await auditFor(t, owner.id, 'user.agent_paused')).toHaveLength(1);
    expect(await auditFor(t, owner.id, 'user.agent_resumed')).toHaveLength(1);
  });

  it('renews an agent for the default number of days', async () => {
    await t.pool.query("UPDATE users SET disables_at = now() + interval '1 day' WHERE id = $1", [
      calendarAgent,
    ]);
    const res = await act(t, b, `/account/agents/${calendarAgent}/renew`);
    expect(queryOf(res).get('notice')).toBe('agents_notice_renewed');
    const days =
      (new Date((await agentRow(t, calendarAgent)).disables_at).getTime() - Date.now()) / DAY;
    expect(days).toBeGreaterThan(89);
    expect(days).toBeLessThanOrEqual(90);
    expect(await auditFor(t, owner.id, 'user.agent_renewed')).toHaveLength(1);
  });

  it('does not let the owner resume an agent an administrator disabled', async () => {
    await t.pool.query(
      "UPDATE users SET status = 'disabled', disabled_at = now(), admin_locked = true WHERE id = $1",
      [calendarAgent],
    );
    const page = await b.go(`${t.issuer}/account/agents/${calendarAgent}`);
    expect(page.body).toContain('Locked by an administrator');
    expect(page.body).toContain('An administrator has locked this agent');
    expect(page.body).not.toContain(`/account/agents/${calendarAgent}/resume"`);
    const res = await act(t, b, `/account/agents/${calendarAgent}/resume`);
    expect(queryOf(res).get('error')).toBe('agents_err_admin_locked');
    expect((await agentRow(t, calendarAgent)).status).toBe('disabled');
    // The administrator's own step: enable the agent again.
    await t.pool.query(
      "UPDATE users SET status = 'active', disabled_at = NULL, admin_locked = false WHERE id = $1",
      [calendarAgent],
    );
  });

  it('deletes an agent only when the confirmation box is ticked', async () => {
    const id = /** @type {string} */ (
      /\/account\/agents\/([0-9a-f-]{36})/.exec(
        (await act(t, b, `/account/agents`, { name: 'Throwaway' })).finalUrl,
      )?.[1]
    );
    const refused = await act(t, b, `/account/agents/${id}/delete`);
    expect(queryOf(refused).get('error')).toBe('agents_err_confirm');
    expect(await agentRow(t, id)).toBeDefined();

    const gone = await act(t, b, `/account/agents/${id}/delete`, { confirm: 'yes' });
    expect(queryOf(gone).get('notice')).toBe('agents_notice_deleted');
    expect(await agentRow(t, id)).toBeUndefined();
    expect((await auditFor(t, owner.id, 'user.agent_deleted'))[0].target_id).toBe(id);
    const after = await b.go(`${t.issuer}/account/agents/${id}`);
    expect(after.res.status).toBe(404);
    expect(after.body).toContain('Agent not found');
  });

  it('answers 404 for a malformed id and for an id that is not there', async () => {
    const malformed = await b.go(`${t.issuer}/account/agents/not-a-uuid`);
    expect(malformed.res.status).toBe(404);
    const unknown = await act(t, b, `/account/agents/${UNUSED_UUID}/pause`);
    expect(unknown.res.status).toBe(404);
  });

  it("keeps one owner's agents away from another person", async () => {
    const intruder = await person(t, 'intruder@example.org', ['staff']);
    const ib = await signIn(t, intruder);
    const before = await agentRow(t, calendarAgent);
    expect((await ib.go(`${t.issuer}/account/agents/${calendarAgent}`)).res.status).toBe(404);
    expect(
      (await act(t, ib, `/account/agents/${calendarAgent}/rename`, { name: 'Mine' })).res.status,
    ).toBe(404);
    expect(
      (await act(t, ib, `/account/agents/${calendarAgent}/groups`, { groups: [] })).res.status,
    ).toBe(404);
    expect(
      (await act(t, ib, `/account/agents/${calendarAgent}/delete`, { confirm: 'yes' })).res.status,
    ).toBe(404);
    expect(await agentRow(t, calendarAgent)).toEqual(before);
  });

  it('refuses a foreign Origin, a cross-site fetch and a wrong CSRF token, on every agent form', async () => {
    // The agent made in the create test: creating one more would reach the owner's limit.
    const target = (
      await t.pool.query(
        "SELECT id FROM users WHERE owner_user_id = $1 AND display_name = 'Research assistant'",
        [owner.id],
      )
    ).rows[0].id;
    const before = await agentRow(t, target);
    const csrf = await csrfOf(t, b);
    const forms = routesOf(t).filter(
      (r) => r.method === 'POST' && r.path.startsWith('/account/agents'),
    );
    // The two approval forms (phase 4) and the four address forms (phase 4b) are checked too: origin,
    // cross-site and CSRF come before them.
    expect(forms.length).toBe(13);
    for (const { path } of forms) {
      const url = withId(path, target);
      const data = { csrf, name: 'Hacked', groups: [], confirm: 'yes' };
      const foreign = await postAs(t, b, url, data, { origin: 'https://evil.example' });
      expect(foreign.res.status, `foreign origin ${path}`).toBe(403);
      const crossSite = await postAs(t, b, url, data, {
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      expect(crossSite.res.status, `cross-site ${path}`).toBe(403);
      for (const origin of [null, 'null', t.origin]) {
        const badToken = await postAs(t, b, url, { ...data, csrf: 'wrong' }, { origin });
        expect(badToken.res.status, `csrf ${path} origin ${origin}`).toBe(403);
      }
    }
    expect(await agentRow(t, target)).toEqual(before);
  });

  it('accepts a real browser form: Origin null with Sec-Fetch-Site same-origin, and a request with neither header when the CSRF token is right', async () => {
    const target = (
      await t.pool.query(
        "SELECT id, display_name FROM users WHERE owner_user_id = $1 AND display_name = 'Research assistant'",
        [owner.id],
      )
    ).rows[0];
    const csrf = await csrfOf(t, b);
    const data = { csrf, name: target.display_name };
    const browserForm = await postAs(t, b, `/account/agents/${target.id}/rename`, data, {
      origin: 'null',
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    expect(browserForm.res.status).toBe(200);
    expect(queryOf(browserForm).get('notice')).toBe('agents_notice_renamed');
    const bare = await postAs(t, b, `/account/agents/${target.id}/rename`, data, { origin: null });
    expect(queryOf(bare).get('notice')).toBe('agents_notice_renamed');
    expect((await agentRow(t, target.id)).display_name).toBe(target.display_name);
  });

  it('shows the agent pages in Finnish with Finnish texts', async () => {
    const fi = await signIn(t, owner, 'fi');
    const { body } = await fi.go(`${t.issuer}/account/agents`);
    expect(body).toContain('Agentit');
    expect(body).toContain('Luo agentti');
    expect(body).toContain('Ryhmät');
  });
});

describe('the owner limit and the freshness rule', () => {
  it('shows the limit message, and refuses a create past it', async () => {
    const owner = await person(t, 'limit.owner@example.org', ['staff']);
    for (const name of ['One', 'Two', 'Three']) {
      await createAgent({ pool: t.pool, config: t.config }, owner.id, name);
    }
    const b = await signIn(t, owner);
    const { body } = await b.go(`${t.issuer}/account/agents`);
    expect(body).toContain('You have reached the limit of 3 agents');
    expect(body).not.toContain(`action="${base(t)}/account/agents"`);
    const res = await act(t, b, `/account/agents`, { name: 'Four' });
    expect(queryOf(res).get('error')).toBe('agents_err_limit');
    expect(await agentCount(t, owner.id)).toBe(3);
  });

  it('asks for an email code before creating, grouping or deleting, but not before renaming', async () => {
    const owner = await person(t, 'stale.owner@example.org', ['staff', 'editors']);
    const agent = await createAgent({ pool: t.pool, config: t.config }, owner.id, 'Stale helper', {
      groups: ['editors'],
    });
    const b = await signIn(t, owner);
    await t.pool.query('UPDATE users SET last_email_verified_at = NULL WHERE id = $1', [owner.id]);

    const page = await b.go(`${t.issuer}/account/agents`);
    expect(page.body).toContain('confirm your email address with a code');
    expect(page.body).not.toContain(`action="${base(t)}/account/agents"`);

    const create = await act(t, b, `/account/agents`, { name: 'Late' });
    expect(queryOf(create).get('error')).toBe('agents_verify_first');
    const groups = await act(t, b, `/account/agents/${agent.id}/groups`, { groups: [] });
    expect(queryOf(groups).get('error')).toBe('agents_verify_first');
    const del = await act(t, b, `/account/agents/${agent.id}/delete`, { confirm: 'yes' });
    expect(queryOf(del).get('error')).toBe('agents_verify_first');
    expect(await agentGroupNames(t, agent.id)).toEqual(['editors']);
    expect(await agentCount(t, owner.id)).toBe(1);

    const rename = await act(t, b, `/account/agents/${agent.id}/rename`, {
      name: 'Renamed',
    });
    expect(queryOf(rename).get('notice')).toBe('agents_notice_renamed');
    expect((await agentRow(t, agent.id)).display_name).toBe('Renamed');
  });
});

describe('owner-group rule (AGENT_OWNER_GROUPS=editors)', () => {
  it('gives a person outside the owner groups no create form, and refuses the POST', async () => {
    const plain = await person(gated, 'plain@example.org', ['staff']);
    const b = await signIn(gated, plain);
    const { body } = await b.go(`${gated.issuer}/account/agents`);
    expect(body).toContain('Your account may not create agents.');
    expect(body).not.toContain(`action="${base(gated)}/account/agents"`);
    const res = await act(gated, b, `/account/agents`, { name: 'Sneaky' });
    expect(res.res.status).toBe(403);
    expect(await agentCount(gated, plain.id)).toBe(0);
    const account = await b.go(`${gated.issuer}/account`);
    expect(account.body).not.toContain(`${base(gated)}/account/agents"`);
  });

  it('lets a person in an owner group create an agent', async () => {
    const editor = await person(gated, 'editor@example.org', ['editors']);
    const b = await signIn(gated, editor);
    const res = await act(gated, b, `/account/agents`, { name: 'Newsletter' });
    expect(res.finalUrl).toMatch(/\/account\/agents\/[0-9a-f-]{36}\?notice=agents_notice_created/);
    expect(await agentCount(gated, editor.id)).toBe(1);
  });

  it('keeps the section for a person who has agents but has lost the owner group', async () => {
    const editor = await person(gated, 'former.editor@example.org', ['editors']);
    await createAgent({ pool: gated.pool, config: gated.config }, editor.id, 'Kept');
    await removeFromGroup(gated, editor.id, 'editors');
    const b = await signIn(gated, editor);
    const account = await b.go(`${gated.issuer}/account`);
    expect(account.body).toContain(`${base(gated)}/account/agents"`);
    const list = await b.go(`${gated.issuer}/account/agents`);
    expect(list.body).toContain('Kept');
    expect(list.body).toContain('Your account may not create agents.');
  });
});

describe('an agent session on /account', () => {
  it('gets the managed page for every /account GET and is refused on every POST, changing nothing', async () => {
    const owner = await person(t, 'agentside.owner@example.org', ['calendar']);
    const agent = await createAgent(
      { pool: t.pool, config: t.config },
      owner.id,
      'Calendar helper',
      {
        groups: ['calendar'],
      },
    );
    const cookie = agentSessionCookie(t, agent.id);
    const accept = { cookie, 'accept-language': 'en' };
    const title = tr('en', 'agents_managed_title');

    for (const path of ['/account', '/account/agents', `/account/agents/${agent.id}`]) {
      const res = await fetch(`${t.issuer}${path.replace(/^\/account/, '/account')}`, {
        headers: accept,
        redirect: 'manual',
      });
      const text = await res.text();
      expect(res.status, `GET ${path}`).toBe(403);
      expect(text, `GET ${path}`).toContain(title);
      expect(text).toContain('agentside.owner');
      expect(text).not.toContain('agentside.owner@example.org');
    }

    const before = await agentRow(t, agent.id);
    const auditBefore = (await auditFor(t, owner.id)).length;
    const posts = routesOf(t).filter((r) => r.method === 'POST');
    expect(posts.length).toBeGreaterThan(20);
    for (const { path } of posts) {
      // Sign-out is the one POST an agent session may reach; it is tested on its own below.
      if (path === '/account/logout') continue;
      const res = await fetch(`${t.issuer}${withId(path, agent.id)}`, {
        method: 'POST',
        headers: {
          ...accept,
          'content-type': FORM,
          origin: t.origin,
        },
        body: 'csrf=x&name=Hacked&groups=1&confirm=yes&code=000000&email=x@example.org',
        redirect: 'manual',
      });
      const text = await res.text();
      expect(res.status, `POST ${path}`).toBe(403);
      expect(text, `POST ${path}`).toContain(title);
    }
    expect(await agentRow(t, agent.id)).toEqual(before);
    expect((await auditFor(t, owner.id)).length).toBe(auditBefore);
    expect(await agentGroupNames(t, agent.id)).toEqual(['calendar']);
  });
});

describe('agent sign-out', () => {
  it('signs an agent out: the account cookie and the provider session are gone, as for a person', async () => {
    const owner = await person(t, 'signout.owner@example.org', ['calendar']);
    const agent = await createAgent(
      { pool: t.pool, config: t.config },
      owner.id,
      'Sign-out helper',
      {
        groups: ['calendar'],
      },
    );
    const sid = `signout-${agent.id}`;
    await t.pool.query(
      `INSERT INTO oidc_payloads (type, id, uid, payload, expires_at)
       VALUES ('Session', $1, $1, '{}'::jsonb, now() + interval '1 day')`,
      [sid],
    );
    const sessionOpen = async () =>
      (await t.pool.query("SELECT 1 FROM oidc_payloads WHERE type = 'Session' AND id = $1", [sid]))
        .rows.length === 1;
    // A stub provider: its session exists until the row is removed, as the real one would.
    const provider = {
      createContext: () => ({}),
      Session: {
        get: async () =>
          (await sessionOpen())
            ? { accountId: agent.id, uid: sid, jti: null, authorizations: {} }
            : undefined,
      },
    };
    const app = express();
    app.use(
      createAccountRouter({
        config: t.config,
        pool: t.pool,
        getProvider: () => provider,
        mailer: /** @type {any} */ ({}),
      }),
    );
    const bp = t.config.basePath ?? '';

    const managed = await request(app).get('/account').set('accept-language', 'en');
    expect(managed.status).toBe(403);
    expect(managed.text).toContain(tr('en', 'agents_managed_title'));
    const csrf = /name="csrf" value="([^"]+)"/.exec(managed.text)?.[1];
    expect(csrf).toBeTruthy();
    expect(managed.text).toContain(`action="${bp}/account/logout"`);

    // A wrong token signs nothing out.
    const refused = await request(app).post('/account/logout').type('form').send({ csrf: 'wrong' });
    expect(refused.status).toBe(303);
    expect(await sessionOpen()).toBe(true);

    const out = await request(app)
      .post('/account/logout')
      .type('form')
      .send({ csrf })
      .set('accept-language', 'en');
    expect(out.status).toBe(303);
    expect(out.headers.location).toBe(`${bp}/account`);
    expect(await sessionOpen()).toBe(false);
    const cleared = [].concat(out.headers['set-cookie'] ?? []).join('\n');
    expect(cleared).toMatch(/tunnus_account=;/);
    expect(cleared).toMatch(/_session=;/);

    // Afterwards the agent's session is gone: /account no longer shows the managed page.
    const after = await request(app).get('/account');
    expect(after.text).not.toContain(tr('en', 'agents_managed_title'));
  });
});

describe('translations for the agent pages', () => {
  const KEYS = [
    'account_agents_title',
    'account_agents_help',
    'agents_state_active',
    'agents_state_paused',
    'agents_state_expired',
    'agents_state_admin_disabled',
    'agents_limit_reached',
    'agents_groups_help',
    'agents_locked_notice',
    'agents_delete_confirm',
    'agents_verify_first',
    'agents_managed_title',
    'agents_managed_body',
    'agents_not_found_title',
    'agents_csrf_refused',
    'agents_notice_created',
    'agents_err_invalid',
    'agents_err_confirm',
    'agents_err_admin_locked',
    'agents_approve_caution',
    'agents_approve_ago_under_minute',
    'agents_approve_ago_minutes',
  ];

  it.each(LOCALES)('has every agent page text in %s, not the key', (locale) => {
    for (const key of KEYS) {
      expect(tr(locale, key), `${locale}.${key}`).not.toBe(key);
    }
  });

  it('writes Finnish and Swedish with their own letters, not English', () => {
    expect(tr('fi', 'agents_managed_title')).toContain('ä');
    expect(tr('sv', 'agents_managed_title')).toContain('ä');
    expect(tr('sv', 'agents_managed_title')).not.toBe(tr('en', 'agents_managed_title'));
    expect(tr('fi', 'agents_state_paused')).not.toBe(tr('en', 'agents_state_paused'));
  });
});
