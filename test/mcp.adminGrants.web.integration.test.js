import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { csrfToken, seal } from '../src/web/sealed.js';
import { startAdmin } from './helpers/admin.js';

// Only a grant for Tunnus's own admin MCP address counts as an admin-MCP client. A grant with the
// mcp scope for another address is listed as a connected app, but gets no identity mode, no
// references and no notice (src/mcp/adminGrants.js, src/web/account.js).

const SID = 'admin-grants-web-sid';

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {string} */
let cookie;
/** @type {string} */
let csrf;
/** @type {string} */
let resourceUrl;

/**
 * A form post to a page route, without following the redirect.
 * @param {string} path
 * @param {Record<string, string>} fields
 */
function post(path, fields) {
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
  const url = new URL(res.headers.get('location') ?? '', t.issuer);
  return url.searchParams.get('notice') ?? url.searchParams.get('error') ?? '';
}

/**
 * @param {string} id
 * @param {string} clientId
 * @param {string} name
 * @param {Record<string, string>} resources
 */
async function grant(id, clientId, name, resources) {
  await t.pool.query(`INSERT INTO oidc_payloads (type, id, payload) VALUES ('Grant', $1, $2)`, [
    id,
    JSON.stringify({
      accountId: t.adminId,
      clientId,
      clientName: name,
      openid: { scope: 'openid mcp' },
      resources,
    }),
  ]);
}

/** @param {string} clientId */
async function modeRow(clientId) {
  const { rows } = await t.pool.query(
    `SELECT identity_mode, chosen FROM mcp_client_settings
      WHERE owner_user_id = $1 AND auth_kind = 'oauth' AND auth_client_key = $2`,
    [t.adminId, clientId],
  );
  return rows[0] ?? null;
}

/** @param {string} clientId */
async function refCount(clientId) {
  const { rows } = await t.pool.query(
    'SELECT count(*)::int AS n FROM mcp_identity_refs WHERE owner_user_id = $1 AND auth_client_key = $2',
    [t.adminId, clientId],
  );
  return rows[0].n;
}

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_admin_grants_web_it', env: { MCP_ENABLED: 'true' } });
  cookie = `tunnus_account=${seal(t.config.keyEncryptionSecret, 'account-session', {
    userId: t.adminId,
    sid: SID,
    exp: Date.now() + 60 * 60 * 1000,
  })}`;
  csrf = csrfToken(t.config.keyEncryptionSecret, SID);
  resourceUrl = t.config.mcp.resourceUrl;
  await grant('g-other', 'app-other', 'Other App', { 'https://other.example.org/mcp': 'mcp' });
  await grant('g-own', 'app-own', 'Own App', { [resourceUrl]: 'mcp' });
  // Never chosen: the upgrade wrote a row for each. Only the admin-MCP client gets the notice.
  await t.pool.query(
    `INSERT INTO mcp_client_settings (owner_user_id, auth_kind, auth_client_key, identity_mode, chosen)
     VALUES ($1, 'oauth', 'app-other', 'open', false), ($1, 'oauth', 'app-own', 'open', false)`,
    [t.adminId],
  );
});

afterAll(async () => {
  await t?.close();
});

describe('the MCP identities page with a grant for another address', () => {
  it('lists only the client that reaches the admin MCP', async () => {
    const res = await fetch(`${t.issuer}/account/mcp-identities`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('OAuth: Own App');
    expect(html).not.toContain('Other App');
  });

  it('refuses to save an identity mode for the other address', async () => {
    const res = await post('/account/mcp/identity-mode', {
      authKind: 'oauth',
      authClientKey: 'app-other',
      mode: 'ref_only',
    });
    expect(noticeOf(res)).toBe('MCP credential not found.');
    expect(await modeRow('app-other')).toEqual({ identity_mode: 'open', chosen: false });
  });

  it('refuses references for the other address, in the form and in bulk', async () => {
    const single = await post('/account/mcp-identities/refs', {
      credential: 'oauth|app-other',
      subjectId: '00000000-0000-0000-0000-000000000000',
    });
    expect(noticeOf(single)).toBe(
      'Could not create reference. Check the selected subject and MCP credential.',
    );
    const bulk = await post('/account/mcp-identities/refs/bulk', {
      credential: 'oauth|app-other',
      inputs: 'someone@example.org',
    });
    expect(noticeOf(bulk)).toBe('Unknown client');
    expect(await refCount('app-other')).toBe(0);
  });

  it('saves the identity mode and creates references for the admin MCP address', async () => {
    const saved = await post('/account/mcp/identity-mode', {
      authKind: 'oauth',
      authClientKey: 'app-own',
      mode: 'ref_only',
    });
    expect(noticeOf(saved)).toBe('MCP identity mode saved.');
    expect(await modeRow('app-own')).toEqual({ identity_mode: 'ref_only', chosen: true });

    const bulk = await post('/account/mcp-identities/refs/bulk', {
      credential: 'oauth|app-own',
      inputs: 'someone@example.org',
    });
    expect(noticeOf(bulk)).toBe('Created 1 temporary reference(s).');
    expect(await refCount('app-own')).toBe(1);
  });
});

describe('the account apps page with a grant for another address', () => {
  it('still lists the other app as a connected app, without an identity link', async () => {
    const html = await (await fetch(`${t.issuer}/account`, { headers: { cookie } })).text();
    // The apps list shows the client id (no provider client is loaded here).
    expect(html).toContain('app-other');
    // The address shows as host and path, with no link.
    expect(html).toContain('other.example.org/mcp');
    expect(html).not.toContain('https://other.example.org/mcp');
    // Only the admin-MCP client gets the link to the names page (and it is chosen now, so no notice).
    expect(html.match(/Choose how names are shown/g)).toHaveLength(1);
    expect(html).not.toContain('/account/mcp/identity-mode');
    expect(html).not.toContain('Open because no mode was ever chosen');
  });
});
