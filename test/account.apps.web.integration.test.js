import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { csrfToken, seal } from '../src/web/sealed.js';
import { startAdmin } from './helpers/admin.js';

// The account page lists every app the person has an unexpired grant for (src/web/account.js,
// src/web/pages.js). The admin is staff; the plain person is not. Grants are written directly.

const ADMIN_SID = 'apps-page-admin-sid';
const PLAIN_SID = 'apps-page-plain-sid';

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {string} */
let adminCookie;
/** @type {string} */
let adminCsrf;
/** @type {string} */
let plainCookie;
/** @type {string} */
let plainId;
/** @type {string} */
let otherId;

/** @param {string} path @param {Record<string, string>} fields @param {{ csrf?: string, cookie?: string }} [opts] */
function post(path, fields, opts = {}) {
  const body = new URLSearchParams({ csrf: opts.csrf ?? adminCsrf, ...fields });
  return fetch(`${t.issuer}${path}`, {
    method: 'POST',
    headers: {
      cookie: opts.cookie ?? adminCookie,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
    redirect: 'manual',
  });
}

/** @param {string} id @param {string} accountId @param {unknown} payload @param {string | null} [expiresSql] */
async function grant(id, accountId, payload, expiresSql = null) {
  await t.pool.query(
    `INSERT INTO oidc_payloads (type, id, payload, expires_at)
     VALUES ('Grant', $1, $2, ${expiresSql ?? 'NULL'})`,
    [id, JSON.stringify({ accountId, ...(payload && typeof payload === 'object' ? payload : {}) })],
  );
}

/** @param {string} path @param {string} cookie */
async function page(path, cookie) {
  const res = await fetch(`${t.issuer}${path}`, { headers: { cookie } });
  return { status: res.status, html: await res.text() };
}

/** @param {string} html @param {string} needle */
const count = (html, needle) => html.split(needle).length - 1;

beforeAll(async () => {
  t = await startAdmin({
    schema: 'account_apps_web_it',
    env: { MCP_ENABLED: 'true' },
    clients: [
      {
        client_id: 'fp-app',
        client_name: 'First Party App',
        client_secret: 'fp-secret',
        redirect_uris: ['https://fp.example.org/cb'],
        token_endpoint_auth_method: 'client_secret_post',
        first_party: true,
      },
    ],
  });
  adminCookie = `tunnus_account=${seal(t.config.keyEncryptionSecret, 'account-session', {
    userId: t.adminId,
    sid: ADMIN_SID,
    exp: Date.now() + 60 * 60 * 1000,
  })}`;
  adminCsrf = csrfToken(t.config.keyEncryptionSecret, ADMIN_SID);

  const plain = await t.pool.query(
    `INSERT INTO users (email, display_name, last_email_verified_at)
     VALUES ('plain@example.org', 'Plain Person', now()) RETURNING id`,
  );
  plainId = plain.rows[0].id;
  plainCookie = `tunnus_account=${seal(t.config.keyEncryptionSecret, 'account-session', {
    userId: plainId,
    sid: PLAIN_SID,
    exp: Date.now() + 60 * 60 * 1000,
  })}`;
  const other = await t.pool.query(
    `INSERT INTO users (email, display_name, last_email_verified_at)
     VALUES ('other@example.org', 'Other Person', now()) RETURNING id`,
  );
  otherId = other.rows[0].id;

  const admin = t.adminId;
  const resourceUrl = t.config.mcp.resourceUrl;

  // A first-party app with six other MCP addresses, in two grants (merged into one row).
  const six = [1, 2, 3, 4, 5, 6].map((n) => `https://svc${n}.example.org/mcp`);
  await grant('g-fp-1', admin, {
    clientId: 'fp-app',
    clientName: 'First Party App',
    openid: { scope: 'openid mcp' },
    resources: Object.fromEntries(six.slice(0, 3).map((u) => [u, 'mcp'])),
    iat: 1_700_000_000,
  });
  await grant('g-fp-2', admin, {
    clientId: 'fp-app',
    clientName: 'First Party App',
    openid: { scope: 'openid mcp' },
    resources: Object.fromEntries(six.slice(3).map((u) => [u, 'mcp'])),
    iat: 1_800_000_000,
  });
  // A registered service with one of those addresses shows its name.
  await t.pool.query(
    `INSERT INTO discovery_services (id, name, type, venue, endpoint_url, mcp_url)
     VALUES ('svc-one', 'Service One', 'test', 'test-venue', 'https://svc1.example.org', 'https://svc1.example.org/mcp')`,
  );

  // The admin MCP address: the app gets the link for staff, and the notice when never chosen.
  await grant('g-own', admin, {
    clientId: 'own-app',
    clientName: 'Own App',
    openid: { scope: 'openid mcp' },
    resources: { [resourceUrl]: 'mcp' },
    iat: 1_750_000_000,
  });
  await t.pool.query(
    `INSERT INTO mcp_client_settings (owner_user_id, auth_kind, auth_client_key, identity_mode, chosen)
     VALUES ($1, 'oauth', 'own-app', 'open', false)`,
    [admin],
  );

  // Scope words, unknown scope, and a plain sign-in.
  await grant('g-scopes', admin, {
    clientId: 'scope-app',
    clientName: 'Scope App',
    openid: { scope: 'openid email profile phone groups offline_access weird_scope' },
    iat: 1_760_000_000,
  });
  await grant('g-signin', admin, {
    clientId: 'signin-app',
    clientName: 'Sign In App',
    openid: { scope: 'openid' },
    iat: 1_760_000_000,
  });

  // Not listed: an expired grant, and a grant of another person.
  await grant(
    'g-expired',
    admin,
    { clientId: 'expired-app', clientName: 'Expired App', openid: { scope: 'openid email' } },
    `now() - interval '1 day'`,
  );
  await grant('g-other-person', otherId, {
    clientId: 'other-person-app',
    clientName: 'Other Person App',
    openid: { scope: 'openid email' },
  });

  // HTML in a client name and in a resource key.
  await grant('g-xss', admin, {
    clientId: 'xss-app',
    clientName: '<img src=x onerror=alert(1)>',
    openid: { scope: 'openid mcp' },
    resources: { '<script>x</script>': 'mcp' },
  });

  // Odd payloads: resources as an array, a string issue time, a non-string scope.
  await grant('g-odd', admin, {
    clientId: 'odd-app',
    clientName: 'Odd App',
    openid: 'not an object',
    resources: ['https://odd.example.org/mcp'],
    iat: 'soon',
  });
  await grant('g-odd-2', admin, { clientId: 42, openid: { scope: 'openid' } });

  // The person without staff rights: an app with the admin address, and a plain sign-in app.
  await grant('g-plain-own', plainId, {
    clientId: 'own-app',
    clientName: 'Own App',
    openid: { scope: 'openid mcp' },
    resources: { [resourceUrl]: 'mcp' },
    iat: 1_750_000_000,
  });
  await grant('g-plain-fp', plainId, {
    clientId: 'fp-app',
    clientName: 'First Party App',
    openid: { scope: 'openid' },
    iat: 1_770_000_000,
  });
});

afterAll(async () => {
  await t?.close();
});

describe('the apps list for staff', () => {
  it('lists a first-party app once, with all its addresses and no identity link', async () => {
    const { status, html } = await page('/account', adminCookie);
    expect(status).toBe(200);
    expect(html).toContain('Apps you are signed in to');
    expect(count(html, '<strong>First Party App</strong>')).toBe(1);
    for (const host of ['svc2.example.org/mcp', 'svc4.example.org/mcp', 'svc6.example.org/mcp']) {
      expect(html).toContain(host);
    }
    expect(html).toContain('Service One');
    expect(html).not.toContain('https://svc1.example.org/mcp');
    // Only the admin address gets the link: the first-party app has none.
    expect(count(html, 'Choose how names are shown')).toBe(1);
    expect(count(html, '/account/mcp/identity-mode')).toBe(0);
  });

  it('gives the admin MCP app the link to the names page and the never-chosen notice', async () => {
    const { html } = await page('/account', adminCookie);
    expect(html).toContain('Tunnus administration (MCP)');
    expect(html).toContain('Choose how names are shown');
    expect(html).toContain('Open because no mode was ever chosen. Choose one.');
    expect(html).toContain('/account/mcp-identities');
  });

  it('writes the scopes in plain words and drops openid and offline_access', async () => {
    const { html } = await page('/account', adminCookie);
    expect(html).toContain('your email address');
    expect(html).toContain('your name and profile');
    expect(html).toContain('your phone number');
    expect(html).toContain('your groups');
    expect(html).toContain('staying signed in while you are away');
    expect(html).toContain('weird_scope');
    expect(html).not.toContain('offline_access');
    expect(html).not.toContain('openid');
  });

  it('lists a plain sign-in app', async () => {
    const { html } = await page('/account', adminCookie);
    expect(html).toContain('Sign In App');
    expect(html).toContain('Sign-in only');
  });

  it('escapes HTML in a client name and in a resource key', async () => {
    const { html } = await page('/account', adminCookie);
    expect(html).not.toContain('<img src=x');
    // esc() writes numeric entities.
    expect(html).toContain('&#60;img src=x onerror=alert(1)&#62;');
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('&#60;script&#62;x&#60;/script&#62;');
  });

  it('does not break on odd grant payloads', async () => {
    const { status, html } = await page('/account', adminCookie);
    expect(status).toBe(200);
    // The array of addresses is not an address map: no address, but the app is listed.
    expect(html).toContain('Odd App');
    expect(html).not.toContain('odd.example.org');
  });

  it("does not list an expired grant or another person's grant", async () => {
    const { html } = await page('/account', adminCookie);
    expect(html).not.toContain('Expired App');
    expect(html).not.toContain('Other Person App');
  });

  it('shows the general link to the names page', async () => {
    const { html } = await page('/account', adminCookie);
    expect(html).toContain('/account/mcp-identities');
  });
});

describe('the apps list in Finnish', () => {
  it('shows the Finnish never-chosen hint and not the English one', async () => {
    const res = await fetch(`${t.issuer}/account`, {
      headers: { cookie: adminCookie, 'accept-language': 'fi' },
    });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('Oikeat nimet näkyvät, koska asetusta ei ole valittu. Valitse asetus.');
    expect(html).not.toContain('Open because no mode was ever chosen');
    expect(html).toContain('Valitse, miten nimet näytetään');
  });
});

describe('the apps list for a person who is not staff', () => {
  it('lists the apps with a grant, without the names links', async () => {
    const { status, html } = await page('/account', plainCookie);
    expect(status).toBe(200);
    expect(html).toContain('First Party App');
    expect(html).toContain('Sign-in only');
    expect(html).toContain('Own App');
    expect(html).not.toContain('Choose how names are shown');
    expect(html).not.toContain('/account/mcp-identities');
    expect(html).not.toContain('Other Person App');
  });
});

describe('ending access', () => {
  it('refuses without the page token and keeps the grants', async () => {
    const res = await post('/account/apps/revoke', { clientId: 'fp-app' }, { csrf: 'wrong' });
    expect(res.status).toBe(403);
    const { rows } = await t.pool.query(
      `SELECT count(*)::int AS n FROM oidc_payloads WHERE type = 'Grant' AND payload->>'accountId' = $1 AND payload->>'clientId' = 'fp-app'`,
      [t.adminId],
    );
    expect(rows[0].n).toBe(2);
  });

  it('removes the grants of a first-party app and its row, and no other app', async () => {
    const res = await post('/account/apps/revoke', { clientId: 'fp-app' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('app_notice=');
    const left = await t.pool.query(
      `SELECT count(*)::int AS n FROM oidc_payloads WHERE type = 'Grant' AND payload->>'accountId' = $1 AND payload->>'clientId' = 'fp-app'`,
      [t.adminId],
    );
    expect(left.rows[0].n).toBe(0);
    const { html } = await page('/account', adminCookie);
    expect(html).not.toContain('First Party App');
    expect(html).toContain('Own App');
    expect(html).toContain('Scope App');
    // The person's own grant for the other first-party app stays.
    const plain = await page('/account', plainCookie);
    expect(plain.html).toContain('First Party App');
  });
});
