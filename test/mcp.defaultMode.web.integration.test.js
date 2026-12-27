import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REAL_NAMES_WARNING } from '../src/mcp/realNamesWarning.js';
import { setMcpIdentityMode } from '../src/mcp/identity.js';
import { csrfToken, seal } from '../src/web/sealed.js';
import { startAdmin } from './helpers/admin.js';

// The warning before open (real names) and the notices of the two MCP pages
// (src/web/account.js, src/web/pages.js). Grants are written directly: the page lists them.

const SID = 'default-mode-web-sid';

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {string} */
let cookie;
/** @type {string} */
let csrf;
/** @type {string} */
let tokenId;

/**
 * A form post to a page route, without following the redirect.
 * @param {string} path
 * @param {Record<string, string>} fields
 * @param {{ csrfValue?: string }} [opts]
 */
function post(path, fields, opts = {}) {
  const body = new URLSearchParams({ csrf: opts.csrfValue ?? csrf, ...fields });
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

/** @param {string} clientId @param {string} name */
async function grant(clientId, name) {
  await t.pool.query(`INSERT INTO oidc_payloads (type, id, payload) VALUES ('Grant', $1, $2)`, [
    `g-${clientId}`,
    JSON.stringify({
      accountId: t.adminId,
      clientId,
      clientName: name,
      openid: { scope: 'openid mcp' },
      // The admin MCP address: only a grant for it counts (src/mcp/adminGrants.js).
      resources: { [t.config.mcp.resourceUrl]: 'mcp' },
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

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_default_mode_web_it', env: { MCP_ENABLED: 'true' } });
  cookie = `tunnus_account=${seal(t.config.keyEncryptionSecret, 'account-session', {
    userId: t.adminId,
    sid: SID,
    exp: Date.now() + 60 * 60 * 1000,
  })}`;
  csrf = csrfToken(t.config.keyEncryptionSecret, SID);
  // The bootstrap token (label 'test') has no row; a second token was never given a mode.
  tokenId = String(
    (
      await t.pool.query("SELECT id FROM admin_tokens WHERE user_id = $1 AND label = 'test'", [
        t.adminId,
      ])
    ).rows[0].id,
  );
  const never = await t.pool.query(
    `INSERT INTO admin_tokens (user_id, token_hash, label, expires_at)
     VALUES ($1, $2, 'never', now() + interval '30 days') RETURNING id`,
    [t.adminId, randomUUID()],
  );
  await t.pool.query(
    `INSERT INTO mcp_client_settings (owner_user_id, auth_kind, auth_client_key, identity_mode, chosen)
     VALUES ($1, 'admin_token', $2, 'open', false)`,
    [t.adminId, String(never.rows[0].id)],
  );
  await grant('app-unset', 'Unset App');
  await grant('app-chosen', 'Chosen App');
  await grant('app-never', 'Never Chosen App');
  await grant('app-restricted', 'Restricted App');
  await setMcpIdentityMode(
    t.pool,
    { ownerUserId: t.adminId, authKind: 'oauth', authClientKey: 'app-chosen' },
    'open',
  );
  // Open because the row was written by the upgrade, never chosen.
  await t.pool.query(
    `INSERT INTO mcp_client_settings (owner_user_id, auth_kind, auth_client_key, identity_mode, chosen)
     VALUES ($1, 'oauth', 'app-never', 'open', false)`,
    [t.adminId],
  );
});

afterAll(async () => {
  await t?.close();
});

describe('the MCP identities page', () => {
  it('shows an unset client in refs only, and says that the admin token applies to MCP use', async () => {
    const res = await fetch(`${t.issuer}/account/mcp-identities`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Open (real names)');
    expect(html).not.toContain('>Open</option>');
    // The unset admin token says what a mode it gets applies to; an unset OAuth client gets no note.
    expect(html).toContain(
      'Refs only for MCP clients, open for scripts and the CLI. A mode you save applies to all of them.',
    );
    expect(html.match(/Refs only for MCP clients/g)).toHaveLength(1);
    expect(html).not.toContain('Applies when an MCP client uses this token.');
    expect(html).toMatch(/<option value="ref_only" selected>Refs only<\/option>/);
  });

  it('marks a never-chosen client with the notice, and opens the section once', async () => {
    const html = await (
      await fetch(`${t.issuer}/account/mcp-identities`, { headers: { cookie } })
    ).text();
    expect(html).toContain('Open because no mode was ever chosen. Choose one.');
    expect(html).toContain(
      'A restricted mode also applies to scripts and the CLI that use this token.',
    );
    expect(html).toContain(
      '2 MCP clients have no chosen identity mode: it is open. Choose one below.',
    );
    expect(html).toMatch(/<details open style="[^"]*">\s*<summary[^>]*>MCP Client Identity Modes/);
    // One OAuth client and one admin token were never chosen: one note each, none for the unset ones.
    expect(html.match(/Open because no mode was ever chosen\. Choose one\./g)).toHaveLength(1);
    expect(html.match(/Open because no mode was ever chosen\. A restricted mode/g)).toHaveLength(1);
  });

  it('lists the warning text of open in the modes legend', async () => {
    const html = await (
      await fetch(`${t.issuer}/account/mcp-identities`, { headers: { cookie } })
    ).text();
    expect(html).toContain(
      'real names and e-mail addresses are shown. Only for an AI that runs locally.',
    );
    expect(html).toContain('temporary references only. New clients start here.');
  });
});

describe('the account apps page', () => {
  it('shows the notice for a never-chosen app next to the link to the names page', async () => {
    const html = await (await fetch(`${t.issuer}/account`, { headers: { cookie } })).text();
    expect(html).toContain('Choose how names are shown');
    expect(html).toContain('/account/mcp-identities"');
    expect(html).not.toContain('Open (real names)');
    expect(html).not.toContain('/account/mcp/identity-mode');
    expect(html).toContain('Open because no mode was ever chosen. Choose one.');
    expect(html.match(/Open because no mode was ever chosen/g)).toHaveLength(1);
  });
});

describe('the warning before open', () => {
  it('shows the page instead of saving open for a client that was never chosen', async () => {
    const res = await post('/account/mcp/identity-mode', {
      authKind: 'oauth',
      authClientKey: 'app-unset',
      mode: 'open',
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Show real names to this client?');
    expect(html).toContain('Unset App');
    expect(html).toContain(REAL_NAMES_WARNING);
    expect(html).toContain('name="confirm" value="yes"');
    expect(html).toMatch(/href="[^"]*\/account\/mcp-identities"/);
    expect(html).toContain('--tn-warning-');
    // Nothing is saved, and the client has no row yet.
    expect(await modeRow('app-unset')).toBeNull();
  });

  it('saves open with confirm=yes, marks it chosen and audits the change without a label', async () => {
    const res = await post('/account/mcp/identity-mode', {
      authKind: 'oauth',
      authClientKey: 'app-unset',
      mode: 'open',
      confirm: 'yes',
    });
    expect(res.status).toBe(302);
    expect(noticeOf(res)).toBe('MCP identity mode saved.');
    expect(await modeRow('app-unset')).toEqual({ identity_mode: 'open', chosen: true });
    const { rows } = await t.pool.query(
      `SELECT details FROM audit_events WHERE action = 'mcp.identity_mode_set' AND actor_user_id = $1
        ORDER BY at DESC LIMIT 1`,
      [t.adminId],
    );
    expect(rows[0].details).toEqual({ auth_kind: 'oauth', identity_mode: 'open' });
    expect(JSON.stringify(rows[0].details)).not.toContain('Unset App');
  });

  it('shows the page for a never-chosen client too, and saves it only with confirm', async () => {
    const page = await post('/account/mcp/identity-mode', {
      authKind: 'oauth',
      authClientKey: 'app-never',
      mode: 'open',
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Never Chosen App');
    expect(await modeRow('app-never')).toEqual({ identity_mode: 'open', chosen: false });
  });

  it('does not show the page when the client is already open by choice', async () => {
    const res = await post('/account/mcp/identity-mode', {
      authKind: 'oauth',
      authClientKey: 'app-chosen',
      mode: 'open',
    });
    expect(res.status).toBe(302);
    expect(noticeOf(res)).toBe('MCP identity mode saved.');
  });

  it('does not show the page for a restricted mode', async () => {
    for (const mode of ['pseudo_ref', 'ref_only']) {
      const res = await post('/account/mcp/identity-mode', {
        authKind: 'oauth',
        authClientKey: 'app-restricted',
        mode,
      });
      expect(res.status, mode).toBe(302);
      expect(noticeOf(res)).toBe('MCP identity mode saved.');
    }
    expect(await modeRow('app-restricted')).toEqual({ identity_mode: 'ref_only', chosen: true });
  });

  it('refuses a forged credential before any page or save', async () => {
    const res = await post('/account/mcp/identity-mode', {
      authKind: 'oauth',
      authClientKey: 'forged-client',
      mode: 'open',
    });
    expect(res.status).toBe(302);
    expect(noticeOf(res)).toBe('MCP credential not found.');
    expect(await modeRow('forged-client')).toBeNull();
  });

  it('refuses a request without the CSRF token', async () => {
    const res = await post(
      '/account/mcp/identity-mode',
      { authKind: 'oauth', authClientKey: 'app-restricted', mode: 'open' },
      { csrfValue: 'wrong' },
    );
    expect(res.status).toBe(403);
    expect(await modeRow('app-restricted')).toEqual({ identity_mode: 'ref_only', chosen: true });
  });

  it('a cancelled warning changes nothing: the page still shows the client as it was', async () => {
    await post('/account/mcp/identity-mode', {
      authKind: 'oauth',
      authClientKey: 'app-restricted',
      mode: 'open',
    });
    expect(await modeRow('app-restricted')).toEqual({ identity_mode: 'ref_only', chosen: true });
  });

  it('the admin token warning names the token and saves open with confirm', async () => {
    const page = await post('/account/mcp/identity-mode', {
      authKind: 'admin_token',
      authClientKey: tokenId,
      mode: 'open',
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Admin token:');
    const saved = await post('/account/mcp/identity-mode', {
      authKind: 'admin_token',
      authClientKey: tokenId,
      mode: 'open',
      confirm: 'yes',
    });
    expect(noticeOf(saved)).toBe('MCP identity mode saved.');
    const { rows } = await t.pool.query(
      "SELECT identity_mode, chosen FROM mcp_client_settings WHERE auth_kind = 'admin_token' AND auth_client_key = $1",
      [tokenId],
    );
    expect(rows[0]).toEqual({ identity_mode: 'open', chosen: true });
  });
});
