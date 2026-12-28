import { randomBytes } from 'node:crypto';
import express from 'express';
import { isAccountUsable, loadUser } from '../accounts.js';
import { audit } from '../audit.js';
import { activeAdminById } from '../admin/auth.js';
import { consume, getVerified, issueCode, verifyCode } from '../codes.js';
import { isValidEmail } from '../emailAddress.js';
import {
  cancelUserEmailRequest,
  confirmUserEmail,
  mayAddUserEmail,
  readPendingUserEmail,
  requestUserEmail,
  UserEmailError,
} from '../userEmail.js';
import {
  checkAgentEmailShape,
  confirmAgentEmail,
  cancelAgentEmailRequest,
  readAgentEmail,
  removeAgentEmail,
  requestAgentEmail,
} from '../agentEmail.js';
import { pickLocale, t } from '../i18n.js';
import { refusedAsCrossSite } from './security.js';
import { parseCookies, seal, unseal, validCsrf, csrfToken } from './sealed.js';
import {
  AgentError,
  createAgent,
  deleteAgent,
  listAgents,
  listAssignableGroups,
  mayOwnAgents,
  pauseAgent,
  readOwnAgent,
  renameAgent,
  renewAgent,
  resumeAgent,
  setAgentGroups,
} from '../agents.js';
import { clientAcceptsAgents } from '../oidc/agentAccess.js';
import { recordSignIn } from '../oidc/loginActivity.js';
import { mayDeleteOwnAccount } from '../inviteRules.js';
import { registerDeleteOwnRoutes } from './accountDelete.js';
import { qrDataUrl } from '../qr.js';
import {
  base32Decode,
  buildOtpAuthUri,
  encryptTotpSecret,
  generateTotpSecret,
  isTotpEligible,
  verifyTotpToken,
  verifyUserTotp,
} from '../totp.js';
import { sendInBackground } from './interactions.js';
import { isStaffUser } from './staff.js';
import { reservedGroupNameError } from '../reservedGroups.js';
import { listPasskeys, needsSecondPasskey } from '../passkeys.js';
import { mayInvite } from '../invitations.js';
import { listPendingJoinsFor } from '../inviteJoin.js';
import { registerInvitationRoutes } from './invitations.js';
import { COOKIE_PASSKEY, registerPasskeyRoutes, sendAccountLogin } from './passkeys.js';
import {
  ACCOUNT_SESSION_MS,
  clearAccountCookie,
  COOKIE_FRESH,
  COOKIE_INVITE_ACCEPT,
  COOKIE_SESSION,
  isFresh,
  markFresh,
  setAccountCookie,
} from './accountSession.js';
import {
  approveAgentLogin,
  clientLabelOf,
  findOwnerAgentLogin,
  normaliseAgentCode,
} from '../agentLogins.js';
import {
  accountCodePage,
  accountPage,
  accountTotpSetupPage,
  errorPage,
  userEmailPage,
  agentApproveCodePage,
  agentApproveConfirmPage,
  agentApproveDonePage,
  agentEditPage,
  agentManagedPage,
  agentMessagePage,
  agentsListPage,
  mcpIdentityPage,
  mcpOpenConfirmPage,
} from './pages.js';
import { getDbMcpState, setDbMcpFixedTime, setDbMcpLock } from '../mcp/dbState.js';
import { grantReachesAdminMcp, hasAdminMcpGrant } from '../mcp/adminGrants.js';
import { registerChangesRoutes, unavailableAdminApi } from './changes.js';
import { afterSignInPath, changesPath } from './changesReturn.js';
import { clearAgentReturn, identityStepOpen, readAgentReturn } from './agentReturn.js';
import { getFixedTimeRemainingMs, isFixedTimeRunning } from '../client/mcpState.js';
import {
  dispatchBackchannelLogout,
  dispatchSessionBackchannelLogouts,
} from '../oidc/backchannel.js';
import { deleteClientIntegrationsForUser } from '../integrations/store.js';
import { errorFields, logger } from '../logger.js';
import {
  addMcpPseudonym,
  createMcpIdentityRefForSubject,
  createMcpIdentitySubject,
  deleteMcpPseudonym,
  ensureMcpIdentitySubjectForOwner,
  extendMcpIdentityRef,
  linkMcpIdentitySubject,
  listMcpIdentityDirectory,
  moveMcpPseudonym,
  revokeMcpIdentityRef,
  setMcpIdentityMode,
  defaultMcpIdentityMode,
  splitSpokenFormText,
  updateMcpPseudonymForms,
} from '../mcp/identity.js';

const FRESH_EMAIL_MS = 10 * 60 * 1000;
const COOKIE_CHALLENGE = 'tunnus_acct_chal';
const COOKIE_SETUP = 'tunnus_totp_setup';
const MAX_PROFILE_PHOTO_BYTES = 1024 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** @param {Buffer} data @returns {string | null} */
function profilePhotoMime(data) {
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  )
    return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)
    return 'image/jpeg';
  if (data.length >= 6 && data.subarray(0, 6).toString('ascii') === 'GIF87a') return 'image/gif';
  if (data.length >= 6 && data.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp';
  return null;
}

/** @param {string} contentType @param {Buffer} body @returns {Buffer | null} */
function extractProfilePhoto(contentType, body) {
  const match = /^multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = match?.[1] || match?.[2]?.trim();
  if (!boundary) return null;
  const marker = Buffer.from(`--${boundary}`);
  let start = body.indexOf(marker);
  if (start < 0) return null;
  while (start >= 0) {
    const headerStart = start + marker.length;
    if (body.subarray(headerStart, headerStart + 2).toString('ascii') === '--') break;
    if (body.subarray(headerStart, headerStart + 2).toString('ascii') === '\r\n') {
      const headersStart = headerStart + 2;
      const headersEnd = body.indexOf(Buffer.from('\r\n\r\n'), headersStart);
      if (headersEnd < 0) return null;
      const headers = body.subarray(headersStart, headersEnd).toString('ascii');
      if (/name="photo"/i.test(headers) && /filename=/i.test(headers)) {
        const dataStart = headersEnd + 4;
        const boundaryAt = body.indexOf(Buffer.from(`\r\n--${boundary}`), dataStart);
        if (boundaryAt < 0) return null;
        return body.subarray(dataStart, boundaryAt);
      }
    }
    start = body.indexOf(marker, start + marker.length);
  }
  return null;
}

/** @param {string} contentType @param {Buffer} body @param {string} fieldName */
function extractMultipartField(contentType, body, fieldName) {
  const match = /^multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = match?.[1] || match?.[2]?.trim();
  if (!boundary) return null;
  const marker = Buffer.from(`--${boundary}`);
  let start = body.indexOf(marker);
  while (start >= 0) {
    const headerStart = start + marker.length;
    if (body.subarray(headerStart, headerStart + 2).toString('ascii') === '--') break;
    if (body.subarray(headerStart, headerStart + 2).toString('ascii') === '\r\n') {
      const headersStart = headerStart + 2;
      const headersEnd = body.indexOf(Buffer.from('\r\n\r\n'), headersStart);
      if (headersEnd < 0) return null;
      const headers = body.subarray(headersStart, headersEnd).toString('ascii');
      if (new RegExp(`name="${fieldName}"`, 'i').test(headers)) {
        const dataStart = headersEnd + 4;
        const boundaryAt = body.indexOf(Buffer.from(`\r\n--${boundary}`), dataStart);
        if (boundaryAt < 0) return null;
        return body.subarray(dataStart, boundaryAt).toString('utf8');
      }
    }
    start = body.indexOf(marker, start + marker.length);
  }
  return null;
}

/**
 * The host and path of an address without the scheme, e.g. `ptv.example.org/mcp`. An odd value is
 * returned as it is.
 * @param {string} address
 * @returns {string}
 */
function hostAndPath(address) {
  try {
    const url = new URL(address);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return address;
    return `${url.host}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return address;
  }
}

/**
 * @typedef {{ address: string, label: string, detail: string }} AppAddress
 */

/**
 * What the apps list shows for each address a grant reaches: the admin MCP (named after the brand),
 * the name of a registered service with that MCP or base URL, or else the host and path. A failed
 * lookup shows the host and path; it never breaks the page.
 * @param {import('pg').Pool} pool
 * @param {{ mcp: { resourceUrl: string }, brand?: { name?: string } }} config
 * @param {string[]} addresses
 * @param {import('../i18n.js').Locale} locale
 * @returns {Promise<Map<string, AppAddress>>}
 */
async function appAddressInfo(pool, config, addresses, locale) {
  /** @type {Map<string, string>} */
  const names = new Map();
  if (addresses.length > 0) {
    try {
      const { rows } = await pool.query(
        `SELECT name, mcp_url, endpoint_url FROM discovery_services
          WHERE disabled = false AND (mcp_url = ANY($1::text[]) OR endpoint_url = ANY($1::text[]))
          ORDER BY name`,
        [addresses],
      );
      // An MCP address names the service first; the base URL is only the fallback.
      for (const r of rows) {
        if (addresses.includes(r.mcp_url) && !names.has(r.mcp_url)) names.set(r.mcp_url, r.name);
      }
      for (const r of rows) {
        if (addresses.includes(r.endpoint_url) && !names.has(r.endpoint_url)) {
          names.set(r.endpoint_url, r.name);
        }
      }
    } catch (err) {
      logger.warn({ err: errorFields(err) }, 'app address lookup failed');
    }
  }
  const brand = config.brand?.name || 'Tunnus';
  /** @type {Map<string, AppAddress>} */
  const out = new Map();
  for (const address of addresses) {
    const detail = hostAndPath(address);
    const label =
      address === config.mcp.resourceUrl
        ? t(locale, 'account_apps_admin_mcp', { brand })
        : names.get(address) || detail;
    out.set(address, { address, label, detail });
  }
  return out;
}

/**
 * Self-service account pages (`<issuer>/account`) for viewing profile and managing TOTP.
 * @param {{
 *   config: import('../config.js').Config,
 *   pool: import('pg').Pool,
 *   getProvider: () => any,
 *   mailer: import('../mail.js').Mailer,
 *   callAdminApi?: (op: any, args: any, user: any) => Promise<any>,
 *   opsById?: Map<string, any>,
 *   spec?: any,
 * }} deps
 */
export function createAccountRouter({
  config,
  pool,
  getProvider,
  mailer,
  callAdminApi,
  opsById,
  spec,
}) {
  const router = express.Router();
  const form = express.urlencoded({ extended: false });
  // Agent accounts are off unless AGENTS_ENABLED=true; a config without the section counts as off.
  const agentsEnabled = config.agents?.enabled === true;

  router.use('/account', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'unsafe-inline' 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; frame-ancestors 'none'",
    );
    next();
  });

  /** @param {any} req */
  const ctxOf = (req) => ({ config, locale: pickLocale(req, config.defaultLocale) });

  /**
   * @param {any} res
   * @param {string} name
   * @param {string} value
   * @param {number} maxAgeSec
   */
  const setCookie = (res, name, value, maxAgeSec) =>
    setAccountCookie(config, res, name, value, maxAgeSec);

  /** @param {any} res @param {string} name */
  const clearCookie = (res, name) => clearAccountCookie(config, res, name);

  /**
   * The session behind the account cookie or an active OIDC provider session, whoever it belongs
   * to: a person or an agent. Only the agent guard below uses it directly.
   * @param {any} req
   * @param {any} res
   */
  async function sessionAccount(req, res) {
    const cookies = parseCookies(String(req.headers.cookie ?? ''));
    const acct = unseal(config.keyEncryptionSecret, 'account-session', cookies[COOKIE_SESSION]);
    let userId = acct?.userId;
    let sid = acct?.sid;
    /** @type {any} */
    let oidcSession = null;

    try {
      const provider = getProvider();
      const oidcCtx = provider.createContext(req, res);
      const session = await provider.Session.get(oidcCtx);
      if (session?.accountId) {
        oidcSession = session;
        if (!userId) {
          userId = session.accountId;
          sid = session.uid || session.accountId;
        }
      }
    } catch {
      // Ignore missing/invalid OIDC session
    }
    if (!userId || !sid) return null;

    const user = await loadUser(pool, userId);
    if (!user) return null;

    const { rows } = await pool.query(
      'SELECT totp_enabled_at, last_email_verified_at FROM users WHERE id = $1',
      [userId],
    );
    const meta = rows[0];
    if (!meta) return null;
    // A session cookie is sealed and lasts an hour, so it cannot be revoked row by row. Recovery
    // sets sessions_valid_from (src/recovery.js); a cookie issued before it is refused here. Read
    // on its own query so the meta query above keeps its shape.
    if (acct) {
      const { rows: validity } = await pool.query(
        'SELECT sessions_valid_from FROM users WHERE id = $1',
        [userId],
      );
      const since = validity[0]?.sessions_valid_from;
      if (since && acct.exp - ACCOUNT_SESSION_MS < new Date(since).getTime()) return null;
    }

    const freshEmail = Boolean(
      meta.last_email_verified_at &&
      Date.now() - new Date(meta.last_email_verified_at).getTime() <= FRESH_EMAIL_MS,
    );

    return {
      user,
      sid: String(sid),
      oidcSession,
      totpEnabled: Boolean(meta.totp_enabled_at),
      freshEmail,
      csrf: csrfToken(config.keyEncryptionSecret, String(sid)),
      cookies,
    };
  }

  /**
   * The signed-in person, for every account page and form. An agent's session is not a person's
   * session, so it resolves to null here (the guard below answers it first).
   * @param {any} req
   * @param {any} res
   */
  async function resolveAccount(req, res) {
    const acct = await sessionAccount(req, res);
    return acct?.user.account_type === 'agent' ? null : acct;
  }

  /** @param {any} req */
  const notFoundAgents = (req) =>
    agentMessagePage(ctxOf(req), {
      title: t(pickLocale(req, config.defaultLocale), 'agents_not_found_title'),
      body: t(pickLocale(req, config.defaultLocale), 'agents_not_found_body'),
      backHref: `${config.basePath}/account`,
      backLabel: t(pickLocale(req, config.defaultLocale), 'agents_back_account'),
    });

  // Agent accounts (docs/agent-accounts-plan.md, phase 3). Everything under /account/agents is
  // answered 404 while AGENTS_ENABLED is off. Then, for every method and every /account path, an
  // agent's own session gets the "managed by its owner" page. This guard runs before any route, so
  // a route added later cannot forget it.
  router.use('/account/agents', (req, res, next) => {
    if (agentsEnabled) return next();
    res.status(404).send(notFoundAgents(req));
  });
  router.use('/account', async (req, res, next) => {
    const acct = await sessionAccount(req, res);
    // A person waiting for approval (docs/invitations-plan.md) may open the account page, the
    // welcome page and sign out. Every other page goes to the welcome page, which says why.
    if (acct?.user.pending_approval) {
      // /delete: a pending person may withdraw (docs/invitations-plan.md, phase 5).
      const open =
        (req.method === 'GET' &&
          (req.path === '/' || req.path === '/welcome' || req.path === '/delete')) ||
        (req.method === 'POST' && (req.path === '/logout' || req.path === '/delete'));
      if (open) return next();
      return void res.redirect(303, `${config.basePath}/account/welcome`);
    }
    if (acct?.user.account_type !== 'agent') return next();
    // The one exception: an agent may sign out, through the same form and CSRF as a person.
    if (req.method === 'POST' && req.path === '/logout') return next();
    res.status(403).send(
      agentManagedPage(ctxOf(req), {
        ownerName: acct.user.owner?.name ?? null,
        csrf: acct.csrf,
        basePath: config.basePath,
      }),
    );
  });

  // Passkeys (docs/passkeys-plan.md). After the agent guard above, so an agent's session never
  // reaches them. Every route answers 404 (or the account page) while passkeys are off.
  registerPasskeyRoutes(router, {
    config,
    pool,
    mailer,
    form,
    resolveAccount,
    ctxOf,
    setCookie,
    clearCookie,
    csrfOk: (sid, sent) => validCsrf(config.keyEncryptionSecret, sid, sent),
    names: { challenge: COOKIE_CHALLENGE },
    challengeMs: FRESH_EMAIL_MS,
  });
  const passkeysOn = config.passkeys?.enabled === true;
  const invitesOn = config.invites?.enabled === true;

  // Invitations (docs/invitations-plan.md, phase 2). After the agent guard and the passkey routes;
  // every route answers 404 while INVITES_ENABLED is off.
  registerInvitationRoutes(router, {
    config,
    pool,
    form,
    resolveAccount,
    ctxOf,
    csrfOk: (sid, sent) => validCsrf(config.keyEncryptionSecret, sid, sent),
    seal: (purpose, value) => seal(config.keyEncryptionSecret, purpose, value),
    unseal: (purpose, raw) => unseal(config.keyEncryptionSecret, purpose, raw),
    hasFreshProof: (req, acct) =>
      isFresh(config, parseCookies(String(req.headers.cookie ?? '')), acct.user.id),
  });
  /**
   * Clear every sign-in cookie of the account pages, as sign-out does. Used after an account is
   * deleted; the browser is signed out in every other way too.
   * @param {any} res
   */
  const clearSignInCookies = (res) => {
    clearCookie(res, COOKIE_SESSION);
    clearCookie(res, COOKIE_CHALLENGE);
    clearCookie(res, COOKIE_SETUP);
    if (passkeysOn) {
      clearCookie(res, COOKIE_FRESH);
      clearCookie(res, COOKIE_PASSKEY);
    }
  };
  // Own deletion (docs/invitations-plan.md, phase 5). Not gated by INVITES_ENABLED: accounts made
  // earlier can still delete themselves. Only people who joined by invitation get the page.
  registerDeleteOwnRoutes(router, {
    config,
    pool,
    form,
    resolveAccount,
    ctxOf,
    csrfOk: (sid, sent) => validCsrf(config.keyEncryptionSecret, sid, sent),
    hasFreshProof: (req, acct) =>
      isFresh(config, parseCookies(String(req.headers.cookie ?? '')), acct.user.id),
    getProvider,
    clearSignInCookies,
  });
  /**
   * Mark this browser fresh for passkey changes after an emailed code. Only when passkeys are on.
   * @param {any} res
   * @param {string} userId
   */
  const setFresh = (res, userId) => {
    if (!passkeysOn) return;
    markFresh(config, res, userId);
  };

  router.get('/account', async (req, res) => {
    const ctx = ctxOf(req);
    const acct = await resolveAccount(req, res);
    if (!acct) {
      return void sendAccountLogin(res, config, ctx);
    }
    // A link was accepted on the invitation page and the person has just signed in: finish it here.
    if (
      invitesOn &&
      !acct.user.pending_approval &&
      unseal(config.keyEncryptionSecret, 'invite-accept', acct.cookies[COOKIE_INVITE_ACCEPT])
    ) {
      return void res.redirect(303, `${config.basePath}/account/join`);
    }
    let mcp = null;
    let mcpIdentities = null;
    /** @type {{ rows: any[] }} */
    let tokenRowsForMcp = { rows: [] };
    /** @type {{ rows: any[] }} */
    let userRowsForMcp = { rows: [] };
    /** @type {any[]} */
    let subjectsForMcp = [];
    if (isStaffUser(acct.user)) {
      const [state, subjects, tokenRows, userRows, adminCheck] = await Promise.all([
        getDbMcpState(pool, acct.user.id),
        listMcpIdentityDirectory(pool, acct.user.id),
        pool.query(
          `SELECT id, label FROM admin_tokens
            WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
            ORDER BY label`,
          [acct.user.id],
        ),
        pool.query(
          "SELECT id, email, display_name FROM users WHERE status = 'active' AND account_type = 'person' ORDER BY display_name, email LIMIT 500",
        ),
        // Running changes needs an active is_admin, read fresh (the group alone is not enough).
        activeAdminById(pool, acct.user.id),
      ]);
      tokenRowsForMcp = tokenRows;
      userRowsForMcp = userRows;
      subjectsForMcp = subjects;
      mcp = {
        fixedTimeRunning: isFixedTimeRunning(state),
        remainingMinutes: Math.ceil(getFixedTimeRemainingMs(state) / 60000),
        listLocked: Boolean(state.listLocked),
        canRunChanges: Boolean(adminCheck?.ok),
        commitList: state.commitList,
        notice: typeof req.query.mcp_notice === 'string' ? req.query.mcp_notice : undefined,
        error: typeof req.query.mcp_error === 'string' ? req.query.mcp_error : undefined,
      };
    }

    const { rows: grantRows } = await pool.query(
      `SELECT id, payload, expires_at
         FROM oidc_payloads
        WHERE type = 'Grant'
          AND payload->>'accountId' = $1
          AND (expires_at IS NULL OR expires_at > now())
        ORDER BY CASE WHEN jsonb_typeof(payload->'iat') = 'number'
                      THEN (payload->>'iat')::bigint END DESC NULLS LAST, id DESC`,
      [acct.user.id],
    );

    // Only a grant for the admin MCP address counts as an admin-MCP client (see mcp/adminGrants.js).
    const adminMcpClientIds = new Set(
      grantRows
        .filter((row) => grantReachesAdminMcp(row.payload, config.mcp.resourceUrl))
        .map((row) => row.payload.clientId),
    );
    // Every client with an unexpired grant gets one row, first-party clients too. The rows are built
    // from the grants: scopes from the openid scope, addresses from the resources keys with a scope.
    /** @type {Map<string, { clientId: string, clientName: string, scopes: Set<string>, addresses: Set<string>, issuedAt: number | null }>} */
    const appsMap = new Map();
    const provider = getProvider ? getProvider() : null;
    for (const row of grantRows) {
      const payload = row.payload;
      const clientId = payload?.clientId;
      if (typeof clientId !== 'string' || !clientId) continue;
      if (!appsMap.has(clientId)) {
        const grantName = typeof payload.clientName === 'string' ? payload.clientName.trim() : '';
        appsMap.set(clientId, {
          clientId,
          clientName: grantName || clientId,
          scopes: new Set(),
          addresses: new Set(),
          issuedAt: null,
        });
      }
      const item = appsMap.get(clientId);
      if (!item) continue;
      if (typeof payload.openid?.scope === 'string') {
        for (const s of payload.openid.scope.split(' ')) {
          if (s) item.scopes.add(s);
        }
      }
      /** @type {unknown} */
      const resources = payload.resources;
      if (resources && typeof resources === 'object' && !Array.isArray(resources)) {
        for (const [address, scope] of Object.entries(
          /** @type {Record<string, unknown>} */ (resources),
        )) {
          if (address && typeof scope === 'string' && scope.trim()) item.addresses.add(address);
        }
      }
      // The sign-in time of the access: the newest grant's issue time.
      const iat = typeof payload.iat === 'number' ? payload.iat : NaN;
      if (Number.isFinite(iat) && (item.issuedAt === null || iat > item.issuedAt)) {
        item.issuedAt = iat;
      }
    }

    const { rows: identitySettingRows } = await pool.query(
      `SELECT auth_client_key, identity_mode, chosen FROM mcp_client_settings
        WHERE owner_user_id = $1 AND auth_kind = 'oauth'`,
      [acct.user.id],
    );
    const identityModes = new Map(
      identitySettingRows.map((r) => [
        r.auth_client_key,
        { mode: r.identity_mode, chosen: r.chosen === true },
      ]),
    );

    let adminUsers = null;
    const isAdmin = acct.user.groups.includes('admin') || Boolean(acct.user.is_admin);
    if (isAdmin) {
      const [userListRes, allGroupsRes] = await Promise.all([
        pool.query(
          "SELECT id, email, display_name FROM users WHERE status = 'active' AND account_type = 'person' ORDER BY display_name, email LIMIT 500",
        ),
        pool.query('SELECT id, name FROM groups ORDER BY name LIMIT 200'),
      ]);
      const userList = userListRes.rows;
      const allGroups = allGroupsRes.rows;

      let selectedUser = null;
      let selectedGroups = [];
      const userSearch =
        typeof req.query.user_search === 'string' ? req.query.user_search.trim() : '';
      if (userSearch) {
        const { rows } = await pool.query(
          `SELECT id, email, display_name FROM users
            WHERE (email = $1 OR id::text = $1 OR display_name ILIKE $2) AND account_type = 'person'
            LIMIT 1`,
          [userSearch, `%${userSearch}%`],
        );
        if (rows[0]) {
          selectedUser = rows[0];
          const { rows: gRows } = await pool.query(
            'SELECT g.id, g.name FROM user_groups ug JOIN groups g ON g.id = ug.group_id WHERE ug.user_id = $1 ORDER BY g.name',
            [selectedUser.id],
          );
          selectedGroups = gRows;
        }
      }

      adminUsers = {
        users: userList,
        selectedUser,
        selectedGroups,
        allGroups,
        userSearch,
        notice: typeof req.query.admin_notice === 'string' ? req.query.admin_notice : undefined,
        error: typeof req.query.admin_error === 'string' ? req.query.admin_error : undefined,
      };
    }

    /** @type {Array<{ clientId: string, clientName: string, scopes: string[], resources: AppAddress[], issuedAt: string | null, isMcp: boolean, adminMcp: boolean, identityChosen?: boolean }>} */
    const apps = [];
    const allAddresses = [
      ...new Set(Array.from(appsMap.values()).flatMap((i) => [...i.addresses])),
    ];
    const addressInfo = await appAddressInfo(pool, config, allAddresses, ctx.locale);
    for (const [clientId, item] of appsMap) {
      if (provider?.Client) {
        try {
          const client = await provider.Client.find(clientId);
          if (client) {
            item.clientName = client.clientName || client.client_name || clientId;
          }
        } catch {
          // ignore
        }
      }
      const adminMcp = adminMcpClientIds.has(clientId);
      const issued = item.issuedAt === null ? null : new Date(item.issuedAt * 1000);
      apps.push({
        clientId: item.clientId,
        clientName: item.clientName,
        scopes: Array.from(item.scopes),
        resources: Array.from(
          item.addresses,
          (address) => addressInfo.get(address) ?? { address, label: address, detail: address },
        ),
        issuedAt: issued && !Number.isNaN(issued.getTime()) ? issued.toISOString() : null,
        isMcp: item.scopes.has('mcp'),
        adminMcp,
        // Only the admin MCP client gets a chosen flag: the identity names are set on the MCP identities page.
        ...(adminMcp ? { identityChosen: identityModes.get(clientId)?.chosen ?? true } : {}),
      });
    }

    if (isStaffUser(acct.user)) {
      const oauthClients = new Map();
      for (const row of grantRows) {
        const payload = row.payload ?? {};
        const clientId = payload.clientId;
        if (clientId && grantReachesAdminMcp(payload, config.mcp.resourceUrl)) {
          oauthClients.set(clientId, payload.clientName || clientId);
        }
      }
      const clients = [
        ...Array.from(oauthClients, ([auth_client_key, label]) => ({
          auth_kind: 'oauth',
          auth_client_key,
          label: 'OAuth: ' + label,
        })),
        ...tokenRowsForMcp.rows.map((r) => ({
          auth_kind: 'admin_token',
          auth_client_key: r.id,
          label: 'Admin token: ' + r.label,
        })),
      ];
      mcpIdentities = {
        subjects: subjectsForMcp,
        clients,
        users: userRowsForMcp.rows.filter((u) => u.id !== acct.user.id),
      };
    }

    const emailNotice =
      req.query.email_notice === 'account_email_added' ? 'account_email_added' : '';
    const pageOptions = {
      basePath: config.basePath,
      email: acct.user.email,
      canAddEmail:
        !acct.user.pending_approval && mayAddUserEmail(acct.user, isStaffUser(acct.user)),
      pendingApproval: Boolean(acct.user.pending_approval),
      emailNotice: emailNotice ? t(ctx.locale, emailNotice) : undefined,
      displayName: acct.user.display_name || acct.user.email || '',
      title: acct.user.title || null,
      phoneNumber: acct.user.phone_number || null,
      profilePhoto:
        acct.user.profile_photo_id && acct.user.profile_photo_mime
          ? `${config.issuer}/profile-photo/${acct.user.profile_photo_id}`
          : null,
      status: acct.user.status,
      isActive: isAccountUsable(acct.user),
      activatesAt: acct.user.activates_at || null,
      disablesAt: acct.user.disables_at || null,
      groups: acct.user.groups,
      totpEnabled: acct.totpEnabled,
      freshEmail: acct.freshEmail,
      csrf: acct.csrf,
      apps,
      isStaff: isStaffUser(acct.user),
      appNotice: typeof req.query.app_notice === 'string' ? req.query.app_notice : undefined,
      profileNotice:
        typeof req.query.profile_notice === 'string' ? req.query.profile_notice : undefined,
      mcp,
      mcpIdentities,
      adminUsers,
      agents: agentsEnabled ? await accountAgentsView(acct.user.id) : null,
      passkeys: passkeysOn ? { count: (await listPasskeys(pool, acct.user.id)).length } : undefined,
      secondPasskey: await needsSecondPasskey(pool, config, acct.user),
      // Shown only to a person who may invite (docs/invitations-plan.md).
      invitations:
        invitesOn && (await mayInvite(pool, acct.user.id, config))
          ? { pendingCount: (await listPendingJoinsFor({ pool, config }, acct.user.id)).length }
          : undefined,
      // Shown to a person who joined by invitation and may delete their own account.
      deleteOwn: mayDeleteOwnAccount(acct.user),
    };
    res.send(accountPage(ctx, pageOptions));
  });

  /**
   * The owner's "Agents" section: shown when the person may own agents or already has some.
   * @param {string} ownerId
   */
  async function accountAgentsView(ownerId) {
    const items = await listAgents(pool, ownerId);
    const mayCreate = (await mayOwnAgents(pool, ownerId, { config })) === null;
    if (!mayCreate && items.length === 0) return null;
    return {
      mayCreate,
      items: items.map((a) => ({ name: a.name, state: a.state, disables_at: a.disables_at })),
    };
  }

  /** Notice keys a redirect may carry. They are translated on the page, never echoed raw. */
  const AGENT_NOTICE_KEYS = new Set([
    'agents_notice_created',
    'agents_notice_created_email',
    'agents_notice_renamed',
    'agents_notice_groups',
    'agents_notice_renewed',
    'agents_notice_paused',
    'agents_notice_resumed',
    'agents_notice_deleted',
    'agents_email_requested_notice',
    'agents_notice_email_confirmed',
    'agents_notice_email_removed',
    'agents_notice_email_cancelled',
    'agents_notice_other_sign_in',
    'agents_notice_sign_in_ended',
  ]);
  /** Error keys a redirect may carry. */
  const AGENT_ERROR_KEYS = new Set([
    'agents_err_invalid',
    'agents_err_group_not_held',
    'agents_err_group_not_allowed',
    'agents_err_limit',
    'agents_err_owner_inactive',
    'agents_err_admin_locked',
    'agents_err_expired',
    'agents_err_confirm',
    'agents_err_generic',
    'agents_verify_first',
    'agents_cannot_create',
    'agents_email_invalid',
    'agents_email_domain',
    'agents_email_limited',
    'agents_email_wrong',
    'account_email_add_first',
  ]);

  /** @param {any} req @param {'notice' | 'error'} name */
  const queryKey = (req, name) => {
    const value = typeof req.query[name] === 'string' ? req.query[name] : '';
    const allowed = name === 'notice' ? AGENT_NOTICE_KEYS : AGENT_ERROR_KEYS;
    return allowed.has(value) ? value : undefined;
  };

  /**
   * An AgentError as a translation key for the owner's page.
   * @param {unknown} err
   */
  const agentErrorKey = (err) => {
    if (!(err instanceof AgentError)) return 'agents_err_generic';
    /** @type {Record<string, string>} */
    const byCode = {
      invalid_request: 'agents_err_invalid',
      group_not_held: 'agents_err_group_not_held',
      group_not_allowed: 'agents_err_group_not_allowed',
      limit_reached: 'agents_err_limit',
      forbidden: 'agents_cannot_create',
      owner_inactive: 'agents_err_owner_inactive',
      admin_locked: 'agents_err_admin_locked',
      expired: 'agents_err_expired',
      confirm: 'agents_err_confirm',
      invalid_email: 'agents_email_invalid',
      email_domain: 'agents_email_domain',
      email_wrong: 'agents_email_wrong',
    };
    return byCode[err.code] ?? 'agents_err_generic';
  };

  /**
   * Group checkboxes send group ids. An id the owner may not give (or that does not exist) is
   * refused, so a forged form cannot reach a group the owner does not hold.
   * @param {Array<{ id: number, name: string }>} assignable
   * @param {unknown} raw
   * @returns {string[]}
   */
  const groupNamesFromIds = (assignable, raw) => {
    const ids = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
    const byId = new Map(assignable.map((g) => [String(g.id), g.name]));
    const names = [];
    for (const id of ids) {
      const name = byId.get(String(id));
      if (!name) throw new AgentError(400, 'group_not_held', 'The owner does not hold this group');
      names.push(name);
    }
    return [...new Set(names)];
  };

  /**
   * A short error page in the account pages' layout.
   * @param {any} req
   * @param {string} key a translation key
   */
  const agentErrorPage = (req, key) => {
    const ctx = ctxOf(req);
    return agentMessagePage(ctx, {
      title: t(ctx.locale, 'error_title'),
      body: t(ctx.locale, key),
      backHref: `${config.basePath}/account/agents`,
      backLabel: t(ctx.locale, 'agents_back_agents'),
    });
  };

  /**
   * The rows of the owner's list, as the list page takes them.
   * @param {string} ownerId
   */
  async function agentListRows(ownerId) {
    const agents = await listAgents(pool, ownerId);
    return agents.map((a) => ({
      id: a.id,
      name: a.name,
      address: a.address,
      state: a.state,
      disables_at: a.disables_at,
      groups: a.groups,
    }));
  }

  /**
   * GET handler for an agent page. A bad or foreign id gives the 404 page.
   * @param {(req: any, res: any, acct: any) => Promise<void>} fn
   */
  const agentGet = (fn) => /** @param {any} req @param {any} res */ async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    try {
      await fn(req, res, acct);
    } catch (err) {
      if (err instanceof AgentError && err.status === 404) {
        return void res.status(404).send(notFoundAgents(req));
      }
      throw err;
    }
  };

  /**
   * POST handler for the agent pages. Order: the person's session, same origin, CSRF token, a
   * fresh email where the action needs one, then the action. `fn` returns the URL to redirect to.
   * AgentError becomes a redirect back to `errorTo` with a translated message; a bad id gives the
   * 404 page; anything else goes to the error handler.
   * @param {string} path
   * @param {{ fresh?: boolean, errorTo: (req: any) => string }} options
   * @param {(req: any, res: any, acct: any) => Promise<string | null>} fn
   */
  const agentPost = (path, { fresh = false, errorTo }, fn) =>
    router.post(path, form, async (req, res) => {
      const acct = await resolveAccount(req, res);
      if (!acct) return void res.redirect(303, `${config.basePath}/account`);
      if (refusedAsCrossSite(req, new URL(config.issuer).origin)) {
        return void res.status(403).send(agentErrorPage(req, 'agents_origin_refused'));
      }
      if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body?.csrf)) {
        return void res.status(403).send(agentErrorPage(req, 'agents_csrf_refused'));
      }
      if (fresh && !acct.freshEmail) {
        const key = acct.user.email === null ? 'account_email_add_first' : 'agents_verify_first';
        return void res.redirect(303, `${errorTo(req)}?error=${key}`);
      }
      try {
        // `fn` returns null when it has already answered (a refused request).
        const to = await fn(req, res, acct);
        if (to !== null) res.redirect(303, to);
      } catch (err) {
        if (err instanceof AgentError && err.status === 404) {
          return void res.status(404).send(notFoundAgents(req));
        }
        if (err instanceof AgentError) {
          return void res.redirect(
            303,
            `${errorTo(req)}?error=${encodeURIComponent(agentErrorKey(err))}`,
          );
        }
        throw err;
      }
    });

  /** @param {any} req */
  const agentIdOf = (req) => String(req.params.id ?? '');
  const listPath = () => `${config.basePath}/account/agents`;
  /** @param {any} req */
  const agentPath = (req) =>
    `${config.basePath}/account/agents/${encodeURIComponent(agentIdOf(req))}`;

  /**
   * Asks for a confirmation code for an agent's address and says what to show next. The mail is
   * sent in the background and never awaited, so the answer does not depend on whether one went
   * out. A taken address gets the same answer as a free one (src/agentEmail.js). The address is
   * never written to the audit log.
   * @param {any} req
   * @param {any} acct
   * @param {string} agentId
   * @param {unknown} rawEmail
   * @returns {Promise<{ notice?: string, error?: string }>}
   */
  async function requestEmailFor(req, acct, agentId, rawEmail) {
    const ctx = ctxOf(req);
    const result = await requestAgentEmail({ pool, config }, acct.user.id, agentId, rawEmail, {
      ip: req.ip ?? null,
    });
    await auditAgent(req, acct, 'user.agent_email_requested', agentId);
    if (result.outcome === 'limited') return { error: 'agents_email_limited' };
    if (result.send) {
      const { email, code, agentName } = result.send;
      sendInBackground(pool, {
        ip: req.ip ?? null,
        kind: 'agent_email_code',
        send: () => {
          if (!mailer.sendAgentEmailCode) throw new Error('mailer cannot send agent codes');
          return mailer.sendAgentEmailCode(email, code, agentName, ctx.locale);
        },
      });
    }
    return { notice: 'agents_email_requested_notice' };
  }

  /**
   * Records one agent action. The owner is the actor.
   * @param {any} req
   * @param {any} acct
   * @param {string} action
   * @param {string} agentId
   * @param {Record<string, unknown>} [details]
   */
  const auditAgent = (req, acct, action, agentId, details = {}) =>
    audit(pool, {
      actorUserId: acct.user.id,
      action,
      targetType: 'user',
      targetId: agentId,
      ip: req.ip ?? null,
      details,
    });

  router.get(
    '/account/agents',
    agentGet(async (req, res, acct) => {
      const ctx = ctxOf(req);
      const owner = acct.user.id;
      const agents = await listAgents(pool, owner);
      const notice = queryKey(req, 'notice');
      const error = queryKey(req, 'error');
      res.send(
        agentsListPage(ctx, {
          basePath: config.basePath,
          csrf: acct.csrf,
          agents: await agentListRows(owner),
          assignable: await listAssignableGroups(pool, owner),
          mayCreate: (await mayOwnAgents(pool, owner, { config })) === null,
          limitReached: agents.length >= config.agents.maxPerOwner,
          maxPerOwner: config.agents.maxPerOwner,
          freshEmail: acct.freshEmail,
          hasEmail: acct.user.email !== null,
          notice: notice ? t(ctx.locale, notice) : undefined,
          error: error ? t(ctx.locale, error) : undefined,
        }),
      );
    }),
  );

  // Approving an agent's sign-in (docs/agent-accounts-plan.md, phase 4). These paths are registered
  // before /account/agents/:id, so "approve" is never read as an agent id. The code travels in a
  // form field, never in a URL.
  router.get(
    '/account/agents/approve',
    agentGet(async (req, res, acct) => {
      res.send(agentApproveCodePage(ctxOf(req), { basePath: config.basePath, csrf: acct.csrf }));
    }),
  );

  agentPost('/account/agents/approve', { errorTo: listPath }, async (req, res, acct) => {
    const ctx = ctxOf(req);
    const owner = acct.user.id;
    const found = await findOwnerAgentLogin(pool, {
      secret: config.keyEncryptionSecret,
      ownerId: owner,
      code: normaliseAgentCode(req.body.code),
      ip: req.ip ?? null,
    });
    if (!found.ok) {
      const key = found.reason === 'limited' ? 'agents_approve_limited' : 'agents_approve_invalid';
      res.status(found.reason === 'limited' ? 429 : 400).send(
        agentApproveCodePage(ctx, {
          basePath: config.basePath,
          csrf: acct.csrf,
          error: t(ctx.locale, key),
        }),
      );
      return null;
    }
    const providerClient = await getProvider().Client.find(found.row.client_id);
    if (
      !clientAcceptsAgents({
        client: providerClient,
        resources: found.row.resources,
        agents: config.agents,
      })
    ) {
      res.status(403).send(
        agentMessagePage(ctx, {
          title: t(ctx.locale, 'error_title'),
          body: t(ctx.locale, 'agent_refused_body'),
          backHref: `${config.basePath}/account/agents/approve`,
          backLabel: t(ctx.locale, 'agents_approve_link'),
        }),
      );
      return null;
    }
    const agents = (await listAgents(pool, owner))
      .filter((a) => a.state === 'active')
      .map((a) => ({ id: a.id, name: a.name }));
    res.send(
      agentApproveConfirmPage(ctx, {
        basePath: config.basePath,
        csrf: acct.csrf,
        code: normaliseAgentCode(req.body.code),
        client: clientLabelOf(found.row.client_id, providerClient),
        waitedSeconds: Number(found.row.waited_seconds),
        agents,
      }),
    );
    return null;
  });

  agentPost('/account/agents/approve/confirm', { errorTo: listPath }, async (req, res, acct) => {
    const ctx = ctxOf(req);
    const result = await approveAgentLogin(pool, {
      secret: config.keyEncryptionSecret,
      agents: config.agents,
      ownerId: acct.user.id,
      code: normaliseAgentCode(req.body.code),
      agentId: String(req.body.agent ?? ''),
      ip: req.ip ?? null,
      findClient: (clientId) => getProvider().Client.find(clientId),
    });
    /** @param {number} status @param {string} key */
    const codePageWithError = (status, key) => {
      res.status(status).send(
        agentApproveCodePage(ctx, {
          basePath: config.basePath,
          csrf: acct.csrf,
          error: t(ctx.locale, key),
        }),
      );
      return null;
    };
    switch (result.outcome) {
      case 'ok':
        res.send(agentApproveDonePage(ctx, { basePath: config.basePath }));
        return null;
      case 'limited':
        return codePageWithError(429, 'agents_approve_limited');
      case 'invalid':
        return codePageWithError(400, 'agents_approve_invalid');
      case 'agent_unusable':
        return codePageWithError(400, 'agents_approve_agent_unusable');
      default:
        res.status(403).send(
          agentMessagePage(ctx, {
            title: t(ctx.locale, 'error_title'),
            body: t(ctx.locale, 'agent_refused_body'),
            backHref: `${config.basePath}/account/agents/approve`,
            backLabel: t(ctx.locale, 'agents_approve_link'),
          }),
        );
        return null;
    }
  });

  router.get(
    '/account/agents/:id',
    agentGet(async (req, res, acct) => {
      const ctx = ctxOf(req);
      const owner = acct.user.id;
      const agent = await readOwnAgent(pool, owner, agentIdOf(req));
      const notice = queryKey(req, 'notice');
      const error = queryKey(req, 'error');
      res.send(
        agentEditPage(ctx, {
          basePath: config.basePath,
          csrf: acct.csrf,
          agent,
          email: await readAgentEmail(pool, owner, agentIdOf(req)),
          assignable: await listAssignableGroups(pool, owner),
          freshEmail: acct.freshEmail,
          hasEmail: acct.user.email !== null,
          defaultDays: config.agents.defaultDays,
          notice: notice ? t(ctx.locale, notice) : undefined,
          error: error ? t(ctx.locale, error) : undefined,
        }),
      );
    }),
  );

  agentPost('/account/agents', { fresh: true, errorTo: listPath }, async (req, res, acct) => {
    const owner = acct.user.id;
    const refusal = await mayOwnAgents(pool, owner, { config });
    if (refusal) {
      // No create form is shown, and the POST is refused outright.
      const ctx = ctxOf(req);
      res.status(403).send(
        agentsListPage(ctx, {
          basePath: config.basePath,
          csrf: acct.csrf,
          agents: await agentListRows(owner),
          assignable: await listAssignableGroups(pool, owner),
          mayCreate: false,
          limitReached: false,
          maxPerOwner: config.agents.maxPerOwner,
          freshEmail: acct.freshEmail,
          hasEmail: acct.user.email !== null,
          error: t(ctx.locale, 'agents_cannot_create'),
        }),
      );
      return null;
    }
    const groups = groupNamesFromIds(await listAssignableGroups(pool, owner), req.body.groups);
    // An optional address is checked before anything is created, so a bad one changes nothing.
    const rawEmail = String(req.body.email ?? '').trim();
    if (rawEmail) checkAgentEmailShape(config, rawEmail);
    const made = await createAgent({ pool, config }, owner, req.body.name, { groups });
    await auditAgent(req, acct, 'user.agent_created', made.id, { groups: made.groups });
    // Came from the identity step: back there only when it is the same owner and the sign-in is still
    // open. Otherwise the agent page says why not. An address asked for here is still asked.
    const back = readAgentReturn(config, req);
    if (back) clearAgentReturn(config, res);
    const home = `${config.basePath}/account/agents/${made.id}`;
    if (back) {
      if (rawEmail) await requestEmailFor(req, acct, made.id, rawEmail);
      if (back.owner !== owner) return `${home}?notice=agents_notice_other_sign_in`;
      if (!(await identityStepOpen(getProvider(), back.interaction, owner))) {
        return `${home}?notice=agents_notice_sign_in_ended`;
      }
      return `${config.basePath}/interaction/${back.interaction}`;
    }
    if (!rawEmail) return `${home}?notice=agents_notice_created`;
    const asked = await requestEmailFor(req, acct, made.id, rawEmail);
    if (asked.error) return `${home}?notice=agents_notice_created&error=${asked.error}`;
    // Created and asked in one step: the notice says both, and the request's own notice is not shown.
    return `${home}?notice=agents_notice_created_email`;
  });

  agentPost('/account/agents/:id/rename', { errorTo: agentPath }, async (req, res, acct) => {
    const agentId = agentIdOf(req);
    await renameAgent({ pool }, acct.user.id, agentId, req.body.name);
    await auditAgent(req, acct, 'user.agent_renamed', agentId);
    return `${agentPath(req)}?notice=agents_notice_renamed`;
  });

  agentPost(
    '/account/agents/:id/groups',
    { fresh: true, errorTo: agentPath },
    async (req, res, acct) => {
      const owner = acct.user.id;
      const agentId = agentIdOf(req);
      const before = await readOwnAgent(pool, owner, agentId);
      const names = groupNamesFromIds(await listAssignableGroups(pool, owner), req.body.groups);
      await setAgentGroups({ pool, config, getProvider }, owner, agentId, names);
      await auditAgent(req, acct, 'user.agent_groups_changed', agentId, {
        added: names.filter((n) => !before.picks.includes(n)),
        removed: before.picks.filter((n) => !names.includes(n)),
      });
      return `${agentPath(req)}?notice=agents_notice_groups`;
    },
  );

  agentPost(
    '/account/agents/:id/renew',
    { fresh: true, errorTo: agentPath },
    async (req, res, acct) => {
      const agentId = agentIdOf(req);
      await renewAgent({ pool, config }, acct.user.id, agentId);
      await auditAgent(req, acct, 'user.agent_renewed', agentId);
      return `${agentPath(req)}?notice=agents_notice_renewed`;
    },
  );

  agentPost('/account/agents/:id/pause', { errorTo: agentPath }, async (req, res, acct) => {
    const agentId = agentIdOf(req);
    await pauseAgent({ pool, config, getProvider }, acct.user.id, agentId);
    await auditAgent(req, acct, 'user.agent_paused', agentId);
    return `${agentPath(req)}?notice=agents_notice_paused`;
  });

  agentPost('/account/agents/:id/resume', { errorTo: agentPath }, async (req, res, acct) => {
    const agentId = agentIdOf(req);
    await resumeAgent({ pool }, acct.user.id, agentId);
    await auditAgent(req, acct, 'user.agent_resumed', agentId);
    return `${agentPath(req)}?notice=agents_notice_resumed`;
  });

  // The agent's own address (docs/agent-accounts-plan.md, "Optional email address"). The address
  // becomes the agent's only once the owner types the code that was mailed to it.
  agentPost(
    '/account/agents/:id/email',
    { fresh: true, errorTo: agentPath },
    async (req, res, acct) => {
      const outcome = await requestEmailFor(req, acct, agentIdOf(req), req.body.email);
      return outcome.error
        ? `${agentPath(req)}?error=${outcome.error}`
        : `${agentPath(req)}?notice=${outcome.notice}`;
    },
  );

  agentPost(
    '/account/agents/:id/email/confirm',
    { fresh: true, errorTo: agentPath },
    async (req, res, acct) => {
      const agentId = agentIdOf(req);
      const result = await confirmAgentEmail(
        { pool, config, getProvider },
        acct.user.id,
        agentId,
        req.body.code,
      );
      // Every failure is the same answer, so the page reveals nothing about the address.
      if (result.outcome !== 'ok') throw new AgentError(400, 'email_wrong', 'The code is wrong');
      await auditAgent(req, acct, 'user.agent_email_confirmed', agentId);
      return `${agentPath(req)}?notice=agents_notice_email_confirmed`;
    },
  );

  agentPost('/account/agents/:id/email/cancel', { errorTo: agentPath }, async (req, res, acct) => {
    await cancelAgentEmailRequest(pool, acct.user.id, agentIdOf(req));
    return `${agentPath(req)}?notice=agents_notice_email_cancelled`;
  });

  agentPost(
    '/account/agents/:id/email/remove',
    { fresh: true, errorTo: agentPath },
    async (req, res, acct) => {
      const agentId = agentIdOf(req);
      const { removed } = await removeAgentEmail(
        { pool, config, getProvider },
        acct.user.id,
        agentId,
      );
      if (removed) await auditAgent(req, acct, 'user.agent_email_removed', agentId);
      return `${agentPath(req)}?notice=agents_notice_email_removed`;
    },
  );

  agentPost(
    '/account/agents/:id/delete',
    { fresh: true, errorTo: agentPath },
    async (req, res, acct) => {
      const agentId = agentIdOf(req);
      if (req.body.confirm !== 'yes') throw new AgentError(400, 'confirm', 'Confirmation required');
      await deleteAgent({ pool, config, getProvider }, acct.user.id, agentId);
      await auditAgent(req, acct, 'user.agent_deleted', agentId);
      return `${listPath()}?notice=agents_notice_deleted`;
    },
  );

  router.get('/profile-photo/:id', async (req, res) => {
    const id = String(req.params.id ?? '');
    if (!UUID_PATTERN.test(id)) return void res.status(404).send('Not found');
    const { rows } = await pool.query(
      'SELECT profile_photo, profile_photo_mime FROM users WHERE profile_photo_id = $1',
      [id],
    );
    const row = rows[0];
    if (!row?.profile_photo || !row.profile_photo_mime)
      return void res.status(404).send('Not found');
    res.set('Cache-Control', 'public, max-age=3600');
    res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.type(row.profile_photo_mime);
    return void res.send(row.profile_photo);
  });

  router.post(
    '/account/profile-photo',
    express.raw({ type: 'multipart/form-data', limit: '2mb' }),
    async (req, res) => {
      const acct = await resolveAccount(req, res);
      if (!acct) return void res.redirect(303, `${config.basePath}/account`);
      const contentType = String(req.headers['content-type'] ?? '');
      const body = Buffer.isBuffer(req.body) ? req.body : null;
      const sentCsrf =
        String(req.headers['x-csrf-token'] ?? '') ||
        (body ? extractMultipartField(contentType, body, 'csrf') : null);
      if (!sentCsrf || !validCsrf(config.keyEncryptionSecret, acct.sid, sentCsrf)) {
        return void res.status(403).send('Invalid CSRF token');
      }
      const photo = body ? extractProfilePhoto(contentType, body) : null;
      if (!photo) return void res.status(400).send('A profile photo file is required');
      if (photo.length === 0 || photo.length > MAX_PROFILE_PHOTO_BYTES) {
        return void res.status(413).send('Profile photo must be 1 MB or smaller');
      }
      const mime = profilePhotoMime(photo);
      if (!mime) return void res.status(415).send('Profile photo must be JPEG, PNG, GIF, or WebP');
      await pool.query(
        `UPDATE users
            SET profile_photo = $2,
                profile_photo_mime = $3,
                profile_photo_id = gen_random_uuid(),
                profile_photo_updated_at = now()
          WHERE id = $1`,
        [acct.user.id, photo, mime],
      );
      res.redirect(
        303,
        `${config.basePath}/account?profile_notice=${encodeURIComponent('Profile photo updated.')}`,
      );
    },
  );

  router.post('/account/profile-photo/remove', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(303, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf)) {
      return void res.status(403).send('Invalid CSRF token');
    }
    await pool.query(
      `UPDATE users
          SET profile_photo = NULL,
              profile_photo_mime = NULL,
              profile_photo_id = gen_random_uuid(),
              profile_photo_updated_at = now()
        WHERE id = $1`,
      [acct.user.id],
    );
    res.redirect(
      303,
      `${config.basePath}/account?profile_notice=${encodeURIComponent('Profile photo removed.')}`,
    );
  });

  router.post('/account/admin/groups/add', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf)) {
      return void res.status(403).send('Invalid CSRF token');
    }
    const isAdmin = acct.user.groups.includes('admin') || Boolean(acct.user.is_admin);
    if (!isAdmin) {
      return void res.status(403).send('Forbidden: admin only');
    }
    const userId = String(req.body.userId ?? '').trim();
    const groupName = String(req.body.groupName ?? '').trim();
    const userSearch = String(req.body.userSearch ?? '').trim();

    if (!userId || !groupName) {
      return void res.redirect(
        302,
        `${config.basePath}/account?user_search=${encodeURIComponent(userSearch)}&admin_error=${encodeURIComponent('User ID and group name are required')}`,
      );
    }

    const GROUP_PATTERN = /^[a-zA-Z0-9_\u00c0-\u017e]+([./:@_-][a-zA-Z0-9_\u00c0-\u017e*]+)*$/;
    if (groupName.length > 128 || !GROUP_PATTERN.test(groupName)) {
      return void res.redirect(
        302,
        `${config.basePath}/account?user_search=${encodeURIComponent(userSearch)}&admin_error=${encodeURIComponent('Invalid group name')}`,
      );
    }
    const reservedName = reservedGroupNameError(groupName);
    if (reservedName) {
      return void res.redirect(
        302,
        `${config.basePath}/account?user_search=${encodeURIComponent(userSearch)}&admin_error=${encodeURIComponent(reservedName)}`,
      );
    }

    const { rows: uRows } = await pool.query(
      'SELECT id, email, account_type FROM users WHERE id = $1',
      [userId],
    );
    if (uRows[0]?.account_type === 'agent') {
      return void res.redirect(
        302,
        `${config.basePath}/account?user_search=${encodeURIComponent(userSearch)}&admin_error=${encodeURIComponent('An agent account cannot be added to a group')}`,
      );
    }
    if (!uRows[0]) {
      return void res.redirect(
        302,
        `${config.basePath}/account?user_search=${encodeURIComponent(userSearch)}&admin_error=${encodeURIComponent('User not found')}`,
      );
    }

    const { rows: gRows } = await pool.query(
      `INSERT INTO groups (name, agents_allowed) VALUES ($1, false)
       ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [groupName],
    );
    const groupId = gRows[0].id;

    await pool.query(
      `INSERT INTO user_groups (user_id, group_id, granted_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, group_id) DO NOTHING`,
      [userId, groupId, acct.user.id],
    );

    await audit(pool, {
      actorUserId: acct.user.id,
      action: 'admin.grant_membership',
      targetType: 'user',
      targetId: userId,
      ip: req.ip ?? null,
      details: { group: groupName },
    });

    res.redirect(
      302,
      `${config.basePath}/account?user_search=${encodeURIComponent(userSearch || uRows[0].email || uRows[0].id)}&admin_notice=${encodeURIComponent(`Added to group ${groupName}`)}`,
    );
  });

  router.post('/account/admin/groups/remove', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf)) {
      return void res.status(403).send('Invalid CSRF token');
    }
    const isAdmin = acct.user.groups.includes('admin') || Boolean(acct.user.is_admin);
    if (!isAdmin) {
      return void res.status(403).send('Forbidden: admin only');
    }
    const userId = String(req.body.userId ?? '').trim();
    const groupName = String(req.body.groupName ?? '').trim();
    const userSearch = String(req.body.userSearch ?? '').trim();

    const { rows: gRows } = await pool.query('SELECT id FROM groups WHERE name = $1', [groupName]);
    if (gRows[0]) {
      await pool.query('DELETE FROM user_groups WHERE user_id = $1 AND group_id = $2', [
        userId,
        gRows[0].id,
      ]);
      await audit(pool, {
        actorUserId: acct.user.id,
        action: 'admin.revoke_membership',
        targetType: 'user',
        targetId: userId,
        ip: req.ip ?? null,
        details: { group: groupName },
      });
    }

    res.redirect(
      302,
      `${config.basePath}/account?user_search=${encodeURIComponent(userSearch)}&admin_notice=${encodeURIComponent(`Removed from group ${groupName}`)}`,
    );
  });

  router.get('/account/mcp-identities', async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!isStaffUser(acct.user)) return void res.status(403).send('Forbidden: admin only');
    const [subjects, userRows, grantRows, tokenRows] = await Promise.all([
      listMcpIdentityDirectory(pool, acct.user.id),
      pool.query(
        "SELECT id, email, display_name FROM users WHERE status = 'active' AND account_type = 'person' ORDER BY display_name, email LIMIT 500",
      ),
      pool.query(
        `SELECT payload FROM oidc_payloads
          WHERE type = 'Grant' AND payload->>'accountId' = $1
            AND (expires_at IS NULL OR expires_at > now())`,
        [acct.user.id],
      ),
      pool.query(
        `SELECT id, label FROM admin_tokens
          WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
          ORDER BY label`,
        [acct.user.id],
      ),
    ]);
    const oauthClients = new Map();
    for (const row of grantRows.rows) {
      const payload = row.payload ?? {};
      const clientId = payload.clientId;
      if (clientId && grantReachesAdminMcp(payload, config.mcp.resourceUrl))
        oauthClients.set(clientId, payload.clientName || clientId);
    }
    const { rows: modeRows } = await pool.query(
      'SELECT auth_kind, auth_client_key, identity_mode, chosen FROM mcp_client_settings WHERE owner_user_id = $1',
      [acct.user.id],
    );
    const modes = new Map(modeRows.map((r) => [r.auth_kind + '|' + r.auth_client_key, r]));
    /** The mode an MCP client gets: the credential's row, else the default for an MCP client. */
    const modeOf = (/** @type {'oauth' | 'admin_token'} */ kind, /** @type {string} */ key) => {
      const row = modes.get(kind + '|' + key);
      return {
        identity_mode: row?.identity_mode ?? defaultMcpIdentityMode(kind, { mcp: true }),
        chosen: row ? row.chosen === true : true,
        unset: !row,
      };
    };
    const clients = [
      ...Array.from(oauthClients, ([auth_client_key, label]) => ({
        auth_kind: 'oauth',
        auth_client_key,
        label: 'OAuth: ' + label,
        ...modeOf('oauth', auth_client_key),
      })),
      ...tokenRows.rows.map((r) => ({
        auth_kind: 'admin_token',
        auth_client_key: r.id,
        label: 'Admin token: ' + r.label,
        ...modeOf('admin_token', r.id),
      })),
    ];
    res.send(
      mcpIdentityPage(ctxOf(req), {
        basePath: config.basePath,
        csrf: acct.csrf,
        ownerId: acct.user.id,
        subjects,
        users: userRows.rows.filter((u) => u.id !== acct.user.id),
        clients,
        notice: typeof req.query.notice === 'string' ? req.query.notice : undefined,
        error: typeof req.query.error === 'string' ? req.query.error : undefined,
      }),
    );
  });

  // Shown when a run of the commit list holds the state row.
  const BUSY_NOTICE = 'A run of the commit list is in progress. Try again in a moment.';
  /**
   * The message of a refusal made by the identity code. Database errors (they carry a code) and
   * anything else get the fallback.
   * @param {unknown} err
   * @param {string} fallback
   */
  const identityErrorText = (err, fallback) => {
    const { message, code } = /** @type {any} */ (err) ?? {};
    return typeof message === 'string' && message.length > 0 && code === undefined
      ? message
      : fallback;
  };
  /**
   * @param {any} res
   * @param {string} message
   * @param {boolean} [isError]
   */
  const identityRedirect = (res, message, isError = false) => {
    const key = isError ? 'error' : 'notice';
    res.redirect(
      302,
      `${config.basePath}/account/mcp-identities?${key}=${encodeURIComponent(message)}`,
    );
  };

  router.post('/account/mcp/identity-mode', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf))
      return void res.status(403).send('Invalid CSRF token');
    if (!isStaffUser(acct.user)) return void res.status(403).send('Forbidden: admin only');
    const authKind = String(req.body.authKind ?? 'oauth');
    if (authKind !== 'oauth' && authKind !== 'admin_token')
      return void identityRedirect(res, 'Invalid MCP credential type.', true);
    const authClientKey = String(req.body.authClientKey ?? req.body.clientId ?? '').trim();
    const mode = String(req.body.mode ?? '');
    if (mode !== 'open' && mode !== 'pseudo_ref' && mode !== 'ref_only')
      return void identityRedirect(res, 'Invalid MCP identity mode.', true);
    let credentialExists = false;
    if (authKind === 'oauth' && authClientKey) {
      credentialExists = await hasAdminMcpGrant(pool, {
        userId: acct.user.id,
        clientId: authClientKey,
        resourceUrl: config.mcp.resourceUrl,
      });
    } else if (authKind === 'admin_token' && authClientKey) {
      const token = await pool.query(
        'SELECT 1 FROM admin_tokens WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()',
        [authClientKey, acct.user.id],
      );
      credentialExists = Boolean(token.rows[0]);
    }
    if (!credentialExists) return void identityRedirect(res, 'MCP credential not found.', true);
    // `open` shows real names: unless it is already open by choice, a page asks first. Nothing is
    // saved until the page is posted again with confirm=yes (same checks above).
    if (mode === 'open' && req.body.confirm !== 'yes') {
      const current = await pool.query(
        `SELECT identity_mode, chosen FROM mcp_client_settings
          WHERE owner_user_id = $1 AND auth_kind = $2 AND auth_client_key = $3`,
        [acct.user.id, authKind, authClientKey],
      );
      const alreadyOpen = current.rows[0]?.identity_mode === 'open' && current.rows[0]?.chosen;
      if (!alreadyOpen) {
        const label =
          authKind === 'oauth'
            ? await oauthClientLabel(acct.user.id, authClientKey)
            : await adminTokenLabel(acct.user.id, authClientKey);
        return void res.status(200).send(
          mcpOpenConfirmPage(ctxOf(req), {
            basePath: config.basePath,
            csrf: acct.csrf,
            authKind,
            authClientKey,
            label,
          }),
        );
      }
    }
    try {
      await setMcpIdentityMode(pool, { ownerUserId: acct.user.id, authKind, authClientKey }, mode);
      await audit(pool, {
        actorUserId: acct.user.id,
        action: 'mcp.identity_mode_set',
        ip: req.ip ?? null,
        details: { auth_kind: authKind, identity_mode: mode },
      });
      identityRedirect(res, 'MCP identity mode saved.');
    } catch {
      identityRedirect(res, 'Invalid MCP identity mode.', true);
    }
  });

  /** The name of an OAuth client as the owner's grant shows it (its id when none). */
  const oauthClientLabel = async (/** @type {string} */ userId, /** @type {string} */ clientId) => {
    const { rows } = await pool.query(
      `SELECT payload->>'clientName' AS name FROM oidc_payloads
        WHERE type = 'Grant' AND payload->>'accountId' = $1 AND payload->>'clientId' = $2
        LIMIT 1`,
      [userId, clientId],
    );
    return rows[0]?.name || clientId;
  };

  /** The label of an admin token of the owner. */
  const adminTokenLabel = async (/** @type {string} */ userId, /** @type {string} */ tokenId) => {
    const { rows } = await pool.query(
      'SELECT label FROM admin_tokens WHERE id = $1 AND user_id = $2',
      [tokenId, userId],
    );
    return 'Admin token: ' + (rows[0]?.label ?? tokenId);
  };

  router.post('/account/mcp-identities/subjects', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf))
      return void res.status(403).send('Invalid CSRF token');
    if (!isStaffUser(acct.user)) return void res.status(403).send('Forbidden: admin only');
    const userId = String(req.body.userId ?? '').trim();
    const label = String(req.body.label ?? '').trim();
    try {
      if (userId)
        await ensureMcpIdentitySubjectForOwner(pool, { ownerUserId: acct.user.id, userId });
      else if (label) await createMcpIdentitySubject(pool, { ownerUserId: acct.user.id, label });
      else
        return void identityRedirect(
          res,
          'Select a Tunnus user or provide an external identity label.',
          true,
        );
      identityRedirect(res, 'Identity subject created or already present.');
    } catch {
      identityRedirect(res, 'Could not create identity subject. It may already exist.', true);
    }
  });

  router.post('/account/mcp-identities/pseudonyms', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf))
      return void res.status(403).send('Invalid CSRF token');
    if (!isStaffUser(acct.user)) return void res.status(403).send('Forbidden: admin only');
    try {
      await addMcpPseudonym(pool, {
        ownerUserId: acct.user.id,
        subjectId: String(req.body.subjectId ?? ''),
        pseudonym: String(req.body.pseudonym ?? ''),
        spokenForms: splitSpokenFormText(req.body.spokenForms),
      });
      identityRedirect(res, 'Label added.');
    } catch (err) {
      identityRedirect(
        res,
        identityErrorText(err, 'Could not add the label. Check that it is unique and valid.'),
        true,
      );
    }
  });

  router.post('/account/mcp-identities/pseudonyms/forms', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf))
      return void res.status(403).send('Invalid CSRF token');
    if (!isStaffUser(acct.user)) return void res.status(403).send('Forbidden: admin only');
    try {
      await updateMcpPseudonymForms(pool, {
        ownerUserId: acct.user.id,
        pseudonymId: String(req.body.pseudonymId ?? ''),
        spokenForms: splitSpokenFormText(req.body.spokenForms),
      });
      identityRedirect(res, 'Spoken forms saved.');
    } catch (err) {
      identityRedirect(res, identityErrorText(err, 'Could not save the spoken forms.'), true);
    }
  });

  router.post('/account/mcp-identities/pseudonyms/move', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf))
      return void res.status(403).send('Invalid CSRF token');
    if (!isStaffUser(acct.user)) return void res.status(403).send('Forbidden: admin only');
    try {
      const outcome = await moveMcpPseudonym(pool, {
        ownerUserId: acct.user.id,
        pseudonymId: String(req.body.pseudonymId ?? ''),
        userId: String(req.body.userId ?? ''),
        ip: req.ip ?? null,
      });
      if (!outcome.ok) return void identityRedirect(res, BUSY_NOTICE, true);
      identityRedirect(
        res,
        'Label moved. Notes, references and other labels stay with the old person.',
      );
    } catch (err) {
      identityRedirect(res, identityErrorText(err, 'Could not move the label.'), true);
    }
  });

  router.post('/account/mcp-identities/pseudonyms/delete', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf))
      return void res.status(403).send('Invalid CSRF token');
    if (!isStaffUser(acct.user)) return void res.status(403).send('Forbidden: admin only');
    const outcome = await deleteMcpPseudonym(pool, {
      ownerUserId: acct.user.id,
      pseudonymId: String(req.body.pseudonymId ?? ''),
    });
    if (!outcome.ok) return void identityRedirect(res, BUSY_NOTICE, true);
    identityRedirect(res, 'Label deleted.');
  });

  router.post('/account/mcp-identities/link', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf))
      return void res.status(403).send('Invalid CSRF token');
    if (!isStaffUser(acct.user)) return void res.status(403).send('Forbidden: admin only');
    const linked = await linkMcpIdentitySubject(pool, {
      ownerUserId: acct.user.id,
      subjectId: String(req.body.subjectId ?? ''),
      userId: String(req.body.userId ?? ''),
    });
    identityRedirect(
      res,
      linked
        ? 'Identity linked.'
        : 'Could not link identity. Check that neither side is already linked.',
      !linked,
    );
  });

  router.post('/account/mcp-identities/refs', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf))
      return void res.status(403).send('Invalid CSRF token');
    if (!isStaffUser(acct.user)) return void res.status(403).send('Forbidden: admin only');
    try {
      const [authKind, authClientKey] = String(req.body.credential ?? '').split('|');
      if ((authKind !== 'oauth' && authKind !== 'admin_token') || !authClientKey)
        throw new Error('Invalid credential');
      if (authKind === 'oauth') {
        const reachesAdminMcp = await hasAdminMcpGrant(pool, {
          userId: acct.user.id,
          clientId: authClientKey,
          resourceUrl: config.mcp.resourceUrl,
        });
        if (!reachesAdminMcp) throw new Error('Unknown client');
      } else {
        const token = await pool.query(
          'SELECT 1 FROM admin_tokens WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()',
          [authClientKey, acct.user.id],
        );
        if (!token.rows[0]) throw new Error('Unknown token');
      }
      let subjectId = String(req.body.subjectId ?? '').trim();
      const userId = String(req.body.userId ?? '').trim();
      if (userId)
        subjectId = (
          await ensureMcpIdentitySubjectForOwner(pool, { ownerUserId: acct.user.id, userId })
        ).id;
      if (!subjectId) throw new Error('Select an identity subject');
      await createMcpIdentityRefForSubject(pool, {
        ownerUserId: acct.user.id,
        authKind,
        authClientKey,
        subjectId,
      });
      identityRedirect(res, 'Temporary reference created (expires in 24 hours).');
    } catch {
      identityRedirect(
        res,
        'Could not create reference. Check the selected subject and MCP credential.',
        true,
      );
    }
  });

  router.post('/account/mcp-identities/refs/bulk', form, express.json(), async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    const sentCsrf = req.body?.csrf || req.headers['x-csrf-token'];
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, sentCsrf)) {
      if (req.headers.accept?.includes('application/json') || req.is('json')) {
        return void res.status(403).json({ ok: false, error: 'Invalid CSRF token' });
      }
      return void res.status(403).send('Invalid CSRF token');
    }
    if (!isStaffUser(acct.user)) {
      if (req.headers.accept?.includes('application/json') || req.is('json')) {
        return void res.status(403).json({ ok: false, error: 'Forbidden: admin only' });
      }
      return void res.status(403).send('Forbidden: admin only');
    }

    try {
      const [authKind, authClientKey] = String(req.body.credential ?? '').split('|');
      if ((authKind !== 'oauth' && authKind !== 'admin_token') || !authClientKey) {
        throw new Error('Invalid credential');
      }
      if (authKind === 'oauth') {
        const reachesAdminMcp = await hasAdminMcpGrant(pool, {
          userId: acct.user.id,
          clientId: authClientKey,
          resourceUrl: config.mcp.resourceUrl,
        });
        if (!reachesAdminMcp) throw new Error('Unknown client');
      } else {
        const token = await pool.query(
          'SELECT 1 FROM admin_tokens WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()',
          [authClientKey, acct.user.id],
        );
        if (!token.rows[0]) throw new Error('Unknown token');
      }

      let rawInputs = req.body.inputs;
      if (typeof rawInputs === 'string') {
        rawInputs = rawInputs
          .split(/[\r\n,;]+/)
          .map((s) => s.trim())
          .filter(Boolean);
      }
      if (!Array.isArray(rawInputs) || rawInputs.length === 0) {
        throw new Error('No users or emails provided');
      }

      const results = [];
      for (const item of rawInputs) {
        let text = String(item || '').trim();
        if (!text) continue;
        const parenMatch = /\(([^)]+@[^)]+)\)/.exec(text);
        if (parenMatch) text = parenMatch[1].trim();
        const angleMatch = /<([^>]+@[^>]+)>/.exec(text);
        if (angleMatch) text = angleMatch[1].trim();
        if (text.includes(' · ')) {
          const parts = text.split(' · ');
          text = parts[parts.length - 1].trim();
        }

        const userQuery = await pool.query(
          `SELECT id, email, display_name FROM users
            WHERE (id::text = $1 OR lower(email) = lower($1)) AND status = 'active' AND account_type = 'person'
            LIMIT 1`,
          [text],
        );
        let subjectId;
        let displayName = text;
        let email = text;
        if (userQuery.rows[0]) {
          const u = userQuery.rows[0];
          if (u.id === acct.user.id) {
            throw new Error(
              'You are always self: no reference is made for the owner. Use self in the client.',
            );
          }
          displayName = u.display_name || u.email || u.id;
          email = u.email;
          const subj = await ensureMcpIdentitySubjectForOwner(pool, {
            ownerUserId: acct.user.id,
            userId: u.id,
          });
          subjectId = subj.id;
        } else {
          const subj = await createMcpIdentitySubject(pool, {
            ownerUserId: acct.user.id,
            label: text,
          });
          subjectId = subj.id;
        }

        const ref = await createMcpIdentityRefForSubject(pool, {
          ownerUserId: acct.user.id,
          authKind,
          authClientKey,
          subjectId,
        });

        results.push({
          email,
          name: displayName,
          ref: `ref:${ref.handle}`,
          expires_at: ref.expires_at,
        });
      }

      if (req.headers.accept?.includes('application/json') || req.is('json')) {
        return void res.json({
          ok: true,
          count: results.length,
          refs: results.map((r) => r.ref),
          items: results,
          text: results.map((r) => r.ref).join('\n'),
        });
      }

      identityRedirect(res, `Created ${results.length} temporary reference(s).`);
    } catch (err) {
      const message = /** @type {any} */ (err).message;
      if (req.headers.accept?.includes('application/json') || req.is('json')) {
        return void res
          .status(400)
          .json({ ok: false, error: message || 'Could not create references' });
      }
      identityRedirect(res, message || 'Could not create references', true);
    }
  });

  router.post('/account/mcp-identities/refs/extend', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf))
      return void res.status(403).send('Invalid CSRF token');
    if (!isStaffUser(acct.user)) return void res.status(403).send('Forbidden: admin only');
    const updated = await extendMcpIdentityRef(pool, {
      ownerUserId: acct.user.id,
      refId: String(req.body.refId ?? ''),
    });
    identityRedirect(
      res,
      updated ? 'Reference extended by 24 hours.' : 'Only active references can be extended.',
      !updated,
    );
  });

  router.post('/account/mcp-identities/refs/revoke', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf))
      return void res.status(403).send('Invalid CSRF token');
    if (!isStaffUser(acct.user)) return void res.status(403).send('Forbidden: admin only');
    const revoked = await revokeMcpIdentityRef(pool, {
      ownerUserId: acct.user.id,
      refId: String(req.body.refId ?? ''),
    });
    identityRedirect(res, revoked ? 'Reference revoked.' : 'Reference not found.', !revoked);
  });

  router.post('/account/apps/revoke', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf)) {
      return void res.status(403).send('Invalid CSRF token');
    }
    const clientId = String(req.body.clientId ?? '').trim();
    if (!clientId) {
      return void res.redirect(302, `${config.basePath}/account`);
    }

    let clientName = clientId;
    try {
      const provider = getProvider ? getProvider() : null;
      if (provider?.Client) {
        const client = await provider.Client.find(clientId);
        if (client) {
          clientName = client.clientName || client.client_name || clientId;
        }
      }
    } catch {
      // ignore
    }

    await pool.query(
      `DELETE FROM oidc_payloads
        WHERE (type = 'Grant' AND payload->>'accountId' = $1 AND payload->>'clientId' = $2)
           OR grant_id IN (
                SELECT id FROM oidc_payloads
                 WHERE type = 'Grant' AND payload->>'accountId' = $1 AND payload->>'clientId' = $2
              )`,
      [acct.user.id, clientId],
    );

    await pool.query(
      `DELETE FROM mcp_identity_refs
        WHERE owner_user_id = $1 AND auth_kind = 'oauth' AND auth_client_key = $2`,
      [acct.user.id, clientId],
    );
    await pool.query(
      `DELETE FROM mcp_client_settings
        WHERE owner_user_id = $1 AND auth_kind = 'oauth' AND auth_client_key = $2`,
      [acct.user.id, clientId],
    );

    await audit(pool, {
      actorUserId: acct.user.id,
      action: 'account_app_revoked',
      targetType: 'client',
      targetId: clientId,
      ip: req.ip ?? null,
    });

    await deleteClientIntegrationsForUser(pool, {
      userId: acct.user.id,
      clientId,
    }).catch(() => undefined);

    void dispatchBackchannelLogout({
      config,
      pool,
      getProvider,
      userId: acct.user.id,
      clientId,
      events: {
        'http://schemas.openid.net/event/backchannel-logout': {},
        'https://tunnus.fi/event/mcp-revoke': { clientId },
      },
    }).catch((err) => {
      logger.warn({ err: errorFields(err), clientId }, 'dispatchBackchannelLogout failed');
    });

    const ctx = ctxOf(req);
    const notice = t(ctx.locale, 'account_apps_revoked_notice', { client: clientName });
    res.redirect(302, `${config.basePath}/account?app_notice=${encodeURIComponent(notice)}`);
  });

  // Lease and lock controls: they live on the Changes page and come back there.
  router.post('/account/mcp/lease', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf)) {
      return void res.status(403).send('Invalid CSRF token');
    }
    if (!isStaffUser(acct.user)) {
      return void res.status(403).send('Forbidden: admin only');
    }
    const action = String(req.body.action ?? '');
    if (action === 'enable') {
      const out = await setDbMcpFixedTime(pool, { minutes: 15, userId: acct.user.id });
      if (!out.ok) return void res.redirect(302, `${changesPath(config)}?mcp_error=busy`);
      await audit(pool, {
        action: 'mcp.lease_enabled',
        actorUserId: acct.user.id,
        ip: req.ip ?? null,
        details: { minutes: 15 },
      });
      return void res.redirect(302, `${changesPath(config)}?mcp_notice=lease_enabled`);
    }
    if (action === 'cancel') {
      const out = await setDbMcpFixedTime(pool, { minutes: 0, userId: acct.user.id });
      if (!out.ok) return void res.redirect(302, `${changesPath(config)}?mcp_error=busy`);
      await audit(pool, {
        action: 'mcp.lease_cancelled',
        actorUserId: acct.user.id,
        ip: req.ip ?? null,
      });
      return void res.redirect(302, `${changesPath(config)}?mcp_notice=lease_cancelled`);
    }
    res.redirect(302, changesPath(config));
  });

  router.post('/account/mcp/lock', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf)) {
      return void res.status(403).send('Invalid CSRF token');
    }
    if (!isStaffUser(acct.user)) {
      return void res.status(403).send('Forbidden: admin only');
    }
    const locked = req.body.locked === 'true';
    const out = await setDbMcpLock(pool, { locked, userId: acct.user.id });
    if (!out.ok) return void res.redirect(302, `${changesPath(config)}?mcp_error=busy`);
    await audit(pool, {
      action: locked ? 'mcp.list_locked' : 'mcp.list_unlocked',
      actorUserId: acct.user.id,
      ip: req.ip ?? null,
    });
    res.redirect(302, changesPath(config));
  });

  registerChangesRoutes(router, {
    config,
    pool,
    form,
    resolveAccount,
    ctxOf,
    callAdminApi: callAdminApi ?? unavailableAdminApi(),
    opsById: opsById ?? new Map(),
    spec,
    hasFreshProof: (req, acct) => hasFreshProof(req, acct),
  });

  router.post('/account/login', form, async (req, res) => {
    const ctx = ctxOf(req);
    const email = String(req.body.email ?? '')
      .trim()
      .toLowerCase();
    if (!isValidEmail(email)) {
      return void sendAccountLogin(res, config, ctx, { status: 400, error: 'invalid_email' });
    }
    const uid = `acct_${randomBytes(16).toString('base64url')}`;
    const { rows } = await pool.query(
      `SELECT id, status, totp_secret_enc, totp_enabled_at, totp_locked_until, last_email_verified_at
         FROM users
        WHERE email = $1 AND account_type = 'person'`,
      [email],
    );
    const user = rows[0];
    const allowed = Boolean(user);
    const totpReady =
      allowed &&
      isTotpEligible(user, {
        reverifyDays: config.totpEmailReverifyDays,
        allowInactive: true,
      });

    if (allowed && !totpReady) {
      const issued = await issueCode(pool, {
        secret: config.keyEncryptionSecret,
        limits: config.limits,
        email,
        uid,
        ip: req.ip ?? null,
        purpose: 'login',
      });
      if (issued.ok) {
        const link = `${config.issuer}/account`;
        sendInBackground(pool, {
          ip: req.ip ?? null,
          kind: 'sign_in_code',
          send: () => mailer.sendCode(email, issued.code, link, ctx.locale),
        });
      } else {
        await audit(pool, {
          action: 'rate_limited',
          ip: req.ip,
          details: { reason: issued.reason },
        });
      }
    }
    setCookie(
      res,
      COOKIE_CHALLENGE,
      seal(config.keyEncryptionSecret, 'account-challenge', {
        uid,
        email,
        exp: Date.now() + FRESH_EMAIL_MS,
      }),
      600,
    );
    res.send(
      accountCodePage(ctx, `${config.basePath}/account/login/code`, undefined, {
        resendAction: `${config.basePath}/account/login/resend`,
      }),
    );
  });

  router.post('/account/login/resend', form, async (req, res) => {
    const ctx = ctxOf(req);
    const cookies = parseCookies(String(req.headers.cookie ?? ''));
    const chal = unseal(config.keyEncryptionSecret, 'account-challenge', cookies[COOKIE_CHALLENGE]);
    if (!chal) {
      return void res.redirect(303, `${config.basePath}/account`);
    }
    const { rows } = await pool.query(
      "SELECT id, status FROM users WHERE email = $1 AND account_type = 'person'",
      [chal.email],
    );
    const user = rows[0];
    if (user) {
      const issued = await issueCode(pool, {
        secret: config.keyEncryptionSecret,
        limits: config.limits,
        email: chal.email,
        uid: chal.uid,
        ip: req.ip ?? null,
        purpose: 'login',
      });
      if (issued.ok) {
        const link = `${config.issuer}/account`;
        sendInBackground(pool, {
          ip: req.ip ?? null,
          kind: 'sign_in_code',
          send: () => mailer.sendCode(chal.email, issued.code, link, ctx.locale),
        });
      } else {
        await audit(pool, {
          action: 'rate_limited',
          ip: req.ip,
          details: { reason: issued.reason },
        });
      }
    }
    res.send(
      accountCodePage(ctx, `${config.basePath}/account/login/code`, undefined, {
        resendAction: `${config.basePath}/account/login/resend`,
        messageKey: 'code_sent',
      }),
    );
  });

  router.post('/account/login/code', form, async (req, res) => {
    const ctx = ctxOf(req);
    const cookies = parseCookies(String(req.headers.cookie ?? ''));
    const chal = unseal(config.keyEncryptionSecret, 'account-challenge', cookies[COOKIE_CHALLENGE]);
    if (!chal) {
      return void res.redirect(303, `${config.basePath}/account`);
    }
    const code = String(req.body.code ?? '');
    const result = await verifyCode(pool, config.keyEncryptionSecret, chal.uid, code);
    if (result.ok) {
      const { rows } = await pool.query(
        "SELECT id FROM users WHERE email = $1 AND account_type = 'person'",
        [result.email],
      );
      const user = rows[0];
      if (!user) return void res.redirect(303, `${config.basePath}/account`);

      const verified = await getVerified(pool, chal.uid);
      if (verified) await consume(pool, verified.id);
      await pool.query(
        `UPDATE users
            SET last_email_verified_at = now(),
                totp_failed_attempts = 0,
                totp_locked_until = NULL
          WHERE id = $1`,
        [user.id],
      );
      clearCookie(res, COOKIE_CHALLENGE);
      const sid = randomBytes(16).toString('base64url');
      setCookie(
        res,
        COOKIE_SESSION,
        seal(config.keyEncryptionSecret, 'account-session', {
          userId: user.id,
          sid,
          exp: Date.now() + ACCOUNT_SESSION_MS,
        }),
        3600,
      );
      await recordSignIn(pool, user.id);
      setFresh(res, user.id);
      await audit(pool, {
        actorUserId: user.id,
        action: 'account_login',
        targetType: 'user',
        targetId: user.id,
        ip: req.ip,
      });
      return void res.redirect(303, afterSignInPath(config, req, res));
    }

    if (chal.email) {
      const totp = await verifyUserTotp(pool, {
        secret: config.keyEncryptionSecret,
        email: chal.email,
        code,
        reverifyDays: config.totpEmailReverifyDays,
        allowInactive: true,
      });
      if (totp.ok) {
        await pool.query(
          'UPDATE email_codes SET consumed_at = now() WHERE interaction_uid = $1 AND consumed_at IS NULL',
          [chal.uid],
        );
        clearCookie(res, COOKIE_CHALLENGE);
        const sid = randomBytes(16).toString('base64url');
        setCookie(
          res,
          COOKIE_SESSION,
          seal(config.keyEncryptionSecret, 'account-session', {
            userId: totp.userId,
            sid,
            exp: Date.now() + ACCOUNT_SESSION_MS,
          }),
          3600,
        );
        await recordSignIn(pool, totp.userId);
        await audit(pool, {
          actorUserId: totp.userId,
          action: 'account_login_totp',
          targetType: 'user',
          targetId: totp.userId,
          ip: req.ip,
        });
        return void res.redirect(303, afterSignInPath(config, req, res));
      }
      if (totp.reason !== 'not_eligible') {
        await audit(pool, {
          actorUserId: totp.userId,
          action: totp.locked ? 'totp_locked' : 'totp_failed',
          targetType: 'user',
          targetId: totp.userId,
          ip: req.ip,
          details: { reason: totp.reason },
        });
        return void res.status(400).send(
          accountCodePage(ctx, `${config.basePath}/account/login/code`, 'invalid_code', {
            resendAction: `${config.basePath}/account/login/resend`,
          }),
        );
      }
    }

    await audit(pool, { action: 'code_failed', ip: req.ip, details: { locked: result.locked } });
    return void res.status(400).send(
      accountCodePage(ctx, `${config.basePath}/account/login/code`, 'invalid_code', {
        resendAction: `${config.basePath}/account/login/resend`,
      }),
    );
  });

  // Confirming your own address (docs/invitations-plan.md, phase 1). Only an invited person with no
  // address may do this, and only with a fresh passkey proof. Everyone else is sent back to the
  // account page, so the routes reveal nothing more than that.
  const emailUrl = `${config.basePath}/account/email`;
  /**
   * The answer keys of the address routes; translated on the page, never echoed.
   * @param {unknown} err
   */
  const userEmailErrorKey = (err) => {
    if (!(err instanceof UserEmailError)) return 'account_email_invalid';
    /** @type {Record<string, string>} */
    const byCode = {
      invalid_email: 'account_email_invalid',
      email_domain: 'account_email_domain',
      not_found: 'account_email_unavailable',
    };
    return byCode[err.code] ?? 'account_email_invalid';
  };

  /**
   * Guard for the address routes: the person's session, then (for POST) same origin and CSRF.
   * Returns the account, or null after the answer was sent.
   * @param {any} req
   * @param {any} res
   * @param {{ post: boolean }} opts
   */
  async function addressGuard(req, res, { post }) {
    const acct = await resolveAccount(req, res);
    if (!acct || !mayAddUserEmail(acct.user, isStaffUser(acct.user))) {
      res.redirect(303, `${config.basePath}/account`);
      return null;
    }
    if (post) {
      if (refusedAsCrossSite(req, new URL(config.issuer).origin)) {
        res.status(403).send(errorPage(ctxOf(req)));
        return null;
      }
      if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body?.csrf)) {
        res.status(403).send(errorPage(ctxOf(req)));
        return null;
      }
    }
    return acct;
  }

  /**
   * True when this browser has a fresh passkey (or emailed) proof for this person.
   * @param {any} req
   * @param {any} acct
   */
  const hasFreshProof = (req, acct) =>
    isFresh(config, parseCookies(String(req.headers.cookie ?? '')), acct.user.id);

  router.get('/account/email', async (req, res) => {
    if (!passkeysOn) return void res.redirect(303, `${config.basePath}/account`);
    const acct = await addressGuard(req, res, { post: false });
    if (!acct) return;
    if (!hasFreshProof(req, acct))
      return void res.redirect(303, `${config.basePath}/account/passkeys`);
    const ctx = ctxOf(req);
    const pending = await readPendingUserEmail(pool, acct.user.id);
    const notice = req.query.notice === 'account_email_added' ? 'account_email_added' : '';
    const error = [
      'account_email_invalid',
      'account_email_domain',
      'account_email_limited',
      'account_email_wrong',
      'account_email_unavailable',
    ].find((k) => k === req.query.error);
    res.send(
      userEmailPage(ctx, {
        basePath: config.basePath,
        csrf: acct.csrf,
        pending,
        notice: notice ? t(ctx.locale, notice) : undefined,
        error: error ? t(ctx.locale, error) : undefined,
      }),
    );
  });

  router.post('/account/email', form, async (req, res) => {
    if (!passkeysOn) return void res.redirect(303, `${config.basePath}/account`);
    const acct = await addressGuard(req, res, { post: true });
    if (!acct) return;
    if (!hasFreshProof(req, acct))
      return void res.redirect(303, `${config.basePath}/account/passkeys`);
    try {
      const result = await requestUserEmail({ pool, config }, acct.user.id, req.body?.email, {
        ip: req.ip ?? null,
      });
      if (result.outcome === 'limited') {
        return void res.redirect(303, `${emailUrl}?error=account_email_limited`);
      }
      await audit(pool, {
        actorUserId: acct.user.id,
        action: 'account_email_requested',
        targetType: 'user',
        targetId: acct.user.id,
        ip: req.ip ?? null,
      });
      if (result.send) {
        const { email, code } = result.send;
        const locale = ctxOf(req).locale;
        sendInBackground(pool, {
          ip: req.ip ?? null,
          kind: 'user_email_code',
          send: async () => {
            if (!mailer.sendUserEmailCode) throw new Error('mailer cannot send address codes');
            await mailer.sendUserEmailCode(email, code, locale);
          },
        });
      }
      res.redirect(303, emailUrl);
    } catch (err) {
      if (!(err instanceof UserEmailError)) throw err;
      res.redirect(303, `${emailUrl}?error=${userEmailErrorKey(err)}`);
    }
  });

  router.post('/account/email/confirm', form, async (req, res) => {
    if (!passkeysOn) return void res.redirect(303, `${config.basePath}/account`);
    const acct = await addressGuard(req, res, { post: true });
    if (!acct) return;
    if (!hasFreshProof(req, acct))
      return void res.redirect(303, `${config.basePath}/account/passkeys`);
    const result = await confirmUserEmail({ pool, config }, acct.user.id, req.body?.code);
    if (result.outcome !== 'ok') {
      return void res.redirect(303, `${emailUrl}?error=account_email_wrong`);
    }
    await audit(pool, {
      actorUserId: acct.user.id,
      action: 'account_email_added',
      targetType: 'user',
      targetId: acct.user.id,
      ip: req.ip ?? null,
    });
    res.redirect(303, `${config.basePath}/account?email_notice=account_email_added`);
  });

  router.post('/account/email/cancel', form, async (req, res) => {
    if (!passkeysOn) return void res.redirect(303, `${config.basePath}/account`);
    const acct = await addressGuard(req, res, { post: true });
    if (!acct) return;
    await cancelUserEmailRequest(pool, acct.user.id);
    res.redirect(303, emailUrl);
  });

  router.post('/account/verify', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    // No address, no emailed check: the passkey is the check for such an account.
    if (
      !acct ||
      acct.user.email === null ||
      !validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf)
    ) {
      return void res.redirect(303, `${config.basePath}/account`);
    }
    const ctx = ctxOf(req);
    const uid = `acct_${randomBytes(16).toString('base64url')}`;
    // After the code, go back to the passkey page: only this exact value is accepted.
    const next =
      (passkeysOn && req.body.next === 'passkeys' && 'passkeys') ||
      (invitesOn && req.body.next === 'invitations' && 'invitations') ||
      (config.agents?.enabled === true && req.body.next === 'agents' && 'agents') ||
      (req.body.next === 'delete' && 'delete') ||
      undefined;
    const issued = await issueCode(pool, {
      secret: config.keyEncryptionSecret,
      limits: config.limits,
      email: acct.user.email,
      uid,
      ip: req.ip ?? null,
      purpose: 'login',
    });
    if (issued.ok) {
      sendInBackground(pool, {
        ip: req.ip ?? null,
        kind: 'sign_in_code',
        send: () =>
          mailer.sendCode(acct.user.email, issued.code, `${config.issuer}/account`, ctx.locale),
      });
    }
    setCookie(
      res,
      COOKIE_CHALLENGE,
      seal(config.keyEncryptionSecret, 'account-challenge', {
        uid,
        email: acct.user.email,
        exp: Date.now() + FRESH_EMAIL_MS,
        ...(next ? { next } : {}),
      }),
      600,
    );
    res.send(accountCodePage(ctx, `${config.basePath}/account/verify/code`));
  });

  router.post('/account/verify/code', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    const chal = unseal(
      config.keyEncryptionSecret,
      'account-challenge',
      acct?.cookies[COOKIE_CHALLENGE],
    );
    if (!acct || !chal || chal.email !== acct.user.email) {
      return void res.redirect(303, `${config.basePath}/account`);
    }
    const result = await verifyCode(
      pool,
      config.keyEncryptionSecret,
      chal.uid,
      String(req.body.code ?? ''),
    );
    if (!result.ok) {
      await audit(pool, {
        actorUserId: acct.user.id,
        action: 'code_failed',
        ip: req.ip,
        details: { locked: result.locked },
      });
      return void res
        .status(400)
        .send(
          accountCodePage(ctxOf(req), `${config.basePath}/account/verify/code`, 'invalid_code'),
        );
    }
    const verified = await getVerified(pool, chal.uid);
    if (verified) await consume(pool, verified.id);
    await pool.query(
      `UPDATE users
          SET last_email_verified_at = now(),
              totp_failed_attempts = 0,
              totp_locked_until = NULL
        WHERE id = $1`,
      [acct.user.id],
    );
    clearCookie(res, COOKIE_CHALLENGE);
    setFresh(res, acct.user.id);
    const after =
      (chal.next === 'passkeys' && passkeysOn && '/passkeys') ||
      (chal.next === 'invitations' && invitesOn && '/invitations') ||
      (chal.next === 'agents' && config.agents?.enabled === true && '/agents') ||
      (chal.next === 'delete' && '/delete') ||
      '';
    res.redirect(303, `${config.basePath}/account${after}`);
  });

  router.post('/account/totp/start', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (
      !acct ||
      !acct.freshEmail ||
      !validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf)
    ) {
      return void res.redirect(303, `${config.basePath}/account`);
    }
    const { base32 } = generateTotpSecret();
    const issuer = config.brand.name || config.issuer;
    const uri = buildOtpAuthUri({ secretBase32: base32, email: acct.user.email, issuer });
    setCookie(
      res,
      COOKIE_SETUP,
      seal(config.keyEncryptionSecret, 'account-totp-setup', {
        userId: acct.user.id,
        secret: base32,
        exp: Date.now() + FRESH_EMAIL_MS,
      }),
      600,
    );
    res.send(
      accountTotpSetupPage(ctxOf(req), {
        action: `${config.basePath}/account/totp/confirm`,
        cancelHref: `${config.basePath}/account`,
        qrUrl: qrDataUrl(uri),
        secret: base32,
        csrf: acct.csrf,
      }),
    );
  });

  router.post('/account/totp/confirm', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (
      !acct ||
      !acct.freshEmail ||
      !validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf)
    ) {
      return void res.redirect(303, `${config.basePath}/account`);
    }
    const setup = unseal(
      config.keyEncryptionSecret,
      'account-totp-setup',
      acct.cookies[COOKIE_SETUP],
    );
    if (!setup || setup.userId !== acct.user.id || typeof setup.secret !== 'string') {
      return void res.redirect(303, `${config.basePath}/account`);
    }
    const check = verifyTotpToken(base32Decode(setup.secret), String(req.body.code ?? ''));
    if (!check.ok) {
      const issuer = config.brand.name || config.issuer;
      const uri = buildOtpAuthUri({
        secretBase32: setup.secret,
        email: acct.user.email,
        issuer,
      });
      return void res.status(400).send(
        accountTotpSetupPage(ctxOf(req), {
          action: `${config.basePath}/account/totp/confirm`,
          cancelHref: `${config.basePath}/account`,
          qrUrl: qrDataUrl(uri),
          secret: setup.secret,
          csrf: acct.csrf,
          error: 'invalid_code',
        }),
      );
    }
    const secretEnc = encryptTotpSecret(setup.secret, config.keyEncryptionSecret);
    await pool.query(
      `UPDATE users
          SET totp_secret_enc = $2,
              totp_enabled_at = now(),
              totp_last_step = $3,
              totp_failed_attempts = 0,
              totp_locked_until = NULL
        WHERE id = $1`,
      [acct.user.id, secretEnc, check.step],
    );
    await audit(pool, {
      actorUserId: acct.user.id,
      action: 'account_totp_enabled',
      targetType: 'user',
      targetId: acct.user.id,
      ip: req.ip,
    });
    clearCookie(res, COOKIE_SETUP);
    res.redirect(303, `${config.basePath}/account`);
  });

  router.post('/account/totp/disable', form, async (req, res) => {
    const acct = await resolveAccount(req, res);
    if (
      !acct ||
      !acct.freshEmail ||
      !validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf)
    ) {
      return void res.redirect(303, `${config.basePath}/account`);
    }
    await pool.query(
      `UPDATE users
          SET totp_secret_enc = NULL,
              totp_enabled_at = NULL,
              totp_last_step = NULL,
              totp_failed_attempts = 0,
              totp_locked_until = NULL
        WHERE id = $1`,
      [acct.user.id],
    );
    await audit(pool, {
      actorUserId: acct.user.id,
      action: 'account_totp_disabled',
      targetType: 'user',
      targetId: acct.user.id,
      ip: req.ip,
    });
    res.redirect(303, `${config.basePath}/account`);
  });

  router.post('/account/logout', form, async (req, res) => {
    // sessionAccount, not resolveAccount: an agent's session signs out the same way.
    const acct = await sessionAccount(req, res);
    if (acct && !validCsrf(config.keyEncryptionSecret, acct.sid, req.body.csrf)) {
      return void res.redirect(303, `${config.basePath}/account`);
    }
    if (acct?.user?.id) {
      await dispatchSessionBackchannelLogouts({
        config,
        pool,
        getProvider,
        userId: acct.user.id,
        authorizations: acct.oidcSession?.authorizations,
      }).catch(() => undefined);
    }
    if (acct?.oidcSession) {
      await pool.query(
        "DELETE FROM oidc_payloads WHERE type = 'Session' AND (uid = $1 OR id = $2)",
        [acct.oidcSession.uid ?? '', acct.oidcSession.jti ?? ''],
      );
      const oidcPath = config.basePath || '/';
      const secure = config.issuer.startsWith('https:');
      res.clearCookie('_session', { httpOnly: true, sameSite: 'lax', secure, path: oidcPath });
      res.clearCookie('_session.sig', { httpOnly: true, sameSite: 'lax', secure, path: oidcPath });
    }
    clearCookie(res, COOKIE_SESSION);
    clearCookie(res, COOKIE_CHALLENGE);
    clearCookie(res, COOKIE_SETUP);
    if (passkeysOn) {
      clearCookie(res, COOKIE_FRESH);
      clearCookie(res, COOKIE_PASSKEY);
    }
    res.redirect(303, `${config.basePath}/account`);
  });

  return router;
}
