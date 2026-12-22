import { randomBytes } from 'node:crypto';
import { isAccountUsable, loadUser } from '../accounts.js';
import { audit } from '../audit.js';
import { issueCode } from '../codes.js';
import { accountLoginPage, accountCodePage, errorPage, passkeysPage } from './pages.js';
import {
  MAX_PASSKEYS,
  listPasskeys,
  needsEmailReverify,
  registrationOptions,
  removePasskey,
  renamePasskey,
  signinOptions,
  verifyRegistration,
  verifySignin,
} from '../passkeys.js';
import { sendInBackground } from './interactions.js';
import { rateLimit } from './rateLimit.js';
import { passkeyPageCsp, refusedAsCrossSite } from './security.js';

/**
 * Passkey routes of the account pages (docs/passkeys-plan.md): sign-in on the account login page,
 * and the passkey page where a person adds, names and removes passkeys. Everything is answered
 * 404 (or the account page) while PASSKEYS_ENABLED is off.
 */

/** The browser's proof of a fresh email code or passkey, for changes to passkeys. */
export const COOKIE_FRESH = 'tunnus_acct_fresh';
/** The sealed id of a passkey sign-in on the account login page, used once. */
export const COOKIE_PASSKEY = 'tunnus_acct_pk';
const FRESH_MS = 10 * 60 * 1000;
const PASSKEY_LOGIN_MS = 5 * 60 * 1000;
/** Notice and error keys a redirect may carry. They are translated on the page, never echoed. */
const NOTICE_KEYS = new Set([
  'passkeys_notice_added',
  'passkeys_notice_renamed',
  'passkeys_notice_removed',
]);
const ERROR_KEYS = new Set([
  'passkeys_err_add',
  'passkeys_limit',
  'passkey_exists',
  'passkey_failed',
]);

/**
 * Mark the browser fresh for ten minutes. Only the caller decides when this applies (an emailed
 * code, or a passkey); TOTP never does.
 * @param {{ config: import('../config.js').Config, setCookie: Function, seal: (purpose: string, value: unknown) => string }} deps
 * @param {any} res
 * @param {string} userId
 */
export function markFresh(deps, res, userId) {
  deps.setCookie(
    res,
    COOKIE_FRESH,
    deps.seal('account-fresh', { userId, exp: Date.now() + FRESH_MS }),
    FRESH_MS / 1000,
  );
}

/**
 * True when this browser carries a fresh proof for this very person. Another browser's proof, or
 * the shared last_email_verified_at, does not count.
 * @param {{ unseal: (purpose: string, raw: string | undefined) => any }} deps
 * @param {Record<string, string>} cookies
 * @param {string} userId
 */
export function isFresh(deps, cookies, userId) {
  const proof = deps.unseal('account-fresh', cookies[COOKIE_FRESH]);
  return Boolean(proof && proof.userId === userId);
}

/**
 * The account login page with the passkey block, and its content security policy.
 * @param {any} res
 * @param {import('../config.js').Config} config
 * @param {any} ctx
 * @param {{ status?: number, error?: string, passkeyError?: string }} [opts]
 */
export function sendAccountLogin(res, config, ctx, { status = 200, error, passkeyError } = {}) {
  const action = `${config.basePath}/account/login`;
  if (config.passkeys?.enabled !== true) {
    return void res.status(status).send(accountLoginPage(ctx, action, error));
  }
  const optionsUrl = `${config.issuer}/account/login/passkey/options`;
  res.set('Content-Security-Policy', passkeyPageCsp(config, [optionsUrl]));
  res.status(status).send(
    accountLoginPage(ctx, action, error, {
      passkey: {
        optionsUrl,
        action: `${config.issuer}/account/login/passkey`,
        error: passkeyError,
      },
    }),
  );
}

/**
 * @typedef {{
 *   config: import('../config.js').Config,
 *   pool: import('pg').Pool,
 *   mailer: import('../mail.js').Mailer,
 *   form: import('express').RequestHandler,
 *   resolveAccount: (req: any, res: any) => Promise<any>,
 *   ctxOf: (req: any) => { config: any, locale: any },
 *   setCookie: (res: any, name: string, value: string, maxAgeSec: number) => void,
 *   clearCookie: (res: any, name: string) => void,
 *   seal: (purpose: string, value: unknown) => string,
 *   unseal: (purpose: string, raw: string | undefined) => any,
 *   parseCookies: (header: string) => Record<string, string>,
 *   csrfOk: (sid: string, sent: unknown) => boolean,
 *   names: { session: string, challenge: string },
 *   sessionMs: number,
 *   challengeMs: number,
 * }} PasskeyRouteDeps
 */

/**
 * Register the passkey routes on the account router. Call this after the /account agent guard, so
 * an agent's session is refused before any of these routes runs.
 * @param {import('express').Router} router
 * @param {PasskeyRouteDeps} deps
 */
export function registerPasskeyRoutes(router, deps) {
  const {
    config,
    pool,
    mailer,
    form,
    resolveAccount,
    ctxOf,
    setCookie,
    clearCookie,
    seal,
    unseal,
  } = deps;
  const on = () => config.passkeys?.enabled === true;
  const origin = new URL(config.issuer).origin;
  const page = `${config.basePath}/account/passkeys`;
  const limiter = rateLimit({
    capacity: 60,
    windowMs: 60_000,
    retentionMs: 60_000,
    key: (req) => req.ip,
  });
  /** @type {import('express').RequestHandler} */
  const enabledOnly = (_req, res, next) => (on() ? next() : void res.sendStatus(404));

  /**
   * @param {any} req
   * @param {any} res
   * @param {{ json: boolean, fresh: boolean }} opts
   * @returns {Promise<any | null>} the account, or null after the refusal was sent
   */
  async function guard(req, res, { json, fresh }) {
    const ctx = ctxOf(req);
    /** @param {string} error */
    const refuse = (error) => {
      if (json) res.status(403).json({ error });
      else res.status(403).send(errorPage(ctx));
      return null;
    };
    const acct = await resolveAccount(req, res);
    if (!acct) {
      if (json) return refuse('forbidden');
      res.redirect(303, `${config.basePath}/account`);
      return null;
    }
    if (refusedAsCrossSite(req, origin)) return refuse('forbidden');
    const sent = json ? req.get('X-CSRF-Token') : req.body?.csrf;
    if (!deps.csrfOk(acct.sid, sent)) return refuse('csrf');
    if (
      fresh &&
      !isFresh({ unseal }, deps.parseCookies(String(req.headers.cookie ?? '')), acct.user.id)
    ) {
      if (json) return refuse('verify_first');
      res.redirect(303, page);
      return null;
    }
    return acct;
  }

  /** @param {any} req @param {string} auditAction @param {Record<string, unknown>} details */
  const audited = (req, auditAction, details) =>
    audit(pool, { actorUserId: null, action: auditAction, ip: req.ip ?? null, details });

  /**
   * No mailbox, no notice (docs/invitations-plan.md): the change is still audited.
   * @param {any} acct @param {'added' | 'removed'} kind @param {any} req
   */
  const noticeMail = (acct, kind, req) =>
    !acct.user.email ||
    sendInBackground(pool, {
      ip: req.ip ?? null,
      kind: 'passkey_notice',
      send: () => mailer.sendPasskeyNotice(acct.user.email, kind, ctxOf(req).locale),
    });

  // Sign-in on the account login page (no session yet).

  router.post('/account/login/passkey/options', enabledOnly, limiter, async (req, res) => {
    if (refusedAsCrossSite(req, origin)) return void res.status(403).json({ error: 'forbidden' });
    const id = randomBytes(16).toString('base64url');
    const options = await signinOptions(pool, config, {
      binding: `account:${id}`,
      purpose: 'account_signin',
    });
    setCookie(
      res,
      COOKIE_PASSKEY,
      seal('account-passkey', { id, exp: Date.now() + PASSKEY_LOGIN_MS }),
      PASSKEY_LOGIN_MS / 1000,
    );
    res.json(options);
  });

  router.post('/account/login/passkey', enabledOnly, limiter, form, async (req, res) => {
    const ctx = ctxOf(req);
    if (refusedAsCrossSite(req, origin)) return void res.status(403).send(errorPage(ctx));
    const cookies = deps.parseCookies(String(req.headers.cookie ?? ''));
    const pending = unseal('account-passkey', cookies[COOKIE_PASSKEY]);
    clearCookie(res, COOKIE_PASSKEY);
    /** @param {string} reason */
    const failed = async (reason) => {
      await audited(req, 'passkey_failed', { reason });
      return sendAccountLogin(res, config, ctx, { status: 400, passkeyError: 'passkey_failed' });
    };
    if (typeof pending?.id !== 'string') return void (await failed('expired'));

    const result = await verifySignin(pool, config, {
      binding: `account:${pending.id}`,
      purpose: 'account_signin',
      response: req.body?.response,
    });
    if (!result.ok) return void (await failed(result.reason));
    // Like the emailed code, this lets an inactive account reach its own page; it does not refuse.
    const user = await loadUser(pool, result.userId);
    // Only a person gets a sign-in code here; an agent is refused as an unknown passkey.
    if (!user || user.account_type !== 'person') return void (await failed('unknown'));

    const { rows } = await pool.query(
      'SELECT email, last_email_verified_at FROM users WHERE id = $1',
      [user.id],
    );
    if (needsEmailReverify(rows[0] ?? {}, config)) {
      // One emailed code first; the /account/login/code route then signs in.
      const uid = `acct_${randomBytes(16).toString('base64url')}`;
      const issued = await issueCode(pool, {
        secret: config.keyEncryptionSecret,
        limits: config.limits,
        email: user.email,
        uid,
        ip: req.ip ?? null,
        purpose: 'login',
      });
      if (issued.ok) {
        sendInBackground(pool, {
          ip: req.ip ?? null,
          kind: 'sign_in_code',
          send: () =>
            mailer.sendCode(user.email, issued.code, `${config.issuer}/account`, ctx.locale),
        });
      } else {
        await audit(pool, {
          action: 'rate_limited',
          ip: req.ip,
          details: { reason: issued.reason },
        });
      }
      setCookie(
        res,
        deps.names.challenge,
        seal('account-challenge', { uid, email: user.email, exp: Date.now() + deps.challengeMs }),
        deps.challengeMs / 1000,
      );
      return void res.send(
        accountCodePage(ctx, `${config.basePath}/account/login/code`, undefined, {
          resendAction: `${config.basePath}/account/login/resend`,
          messageKey: 'passkey_reverify_prompt',
        }),
      );
    }

    const sid = randomBytes(16).toString('base64url');
    setCookie(
      res,
      deps.names.session,
      seal('account-session', { userId: user.id, sid, exp: Date.now() + deps.sessionMs }),
      deps.sessionMs / 1000,
    );
    clearCookie(res, deps.names.challenge);
    markFresh({ config, setCookie, seal }, res, user.id);
    await audit(pool, {
      actorUserId: user.id,
      action: 'account_login_passkey',
      targetType: 'user',
      targetId: user.id,
      ip: req.ip,
    });
    res.redirect(303, `${config.basePath}/account`);
  });

  // The passkey page.

  router.get('/account/passkeys', async (req, res) => {
    if (!on()) return void res.redirect(302, `${config.basePath}/account`);
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(302, `${config.basePath}/account`);
    const ctx = ctxOf(req);
    const rpId = config.passkeys.rpId;
    const passkeys = await listPasskeys(pool, acct.user.id);
    const { rows } = await pool.query('SELECT passkey_user_handle FROM users WHERE id = $1', [
      acct.user.id,
    ]);
    const handle = rows[0]?.passkey_user_handle;
    const current = passkeys.filter((k) => k.rpId === rpId);
    const notice = typeof req.query.notice === 'string' ? req.query.notice : '';
    const error = typeof req.query.error === 'string' ? req.query.error : '';
    res.set(
      'Content-Security-Policy',
      passkeyPageCsp(config, [
        `${config.issuer}/account/passkeys/options`,
        `${config.issuer}/account/passkeys/verify/options`,
      ]),
    );
    res.send(
      passkeysPage(ctx, {
        csrf: acct.csrf,
        passkeys,
        rpId,
        hasEmail: acct.user.email !== null,
        fresh: isFresh(
          { unseal },
          deps.parseCookies(String(req.headers.cookie ?? '')),
          acct.user.id,
        ),
        usable: isAccountUsable(acct.user),
        atLimit: passkeys.length >= MAX_PASSKEYS,
        hasPasskeyForRp: current.length > 0,
        signal: handle
          ? {
              rpId,
              userId: handle,
              allAcceptedCredentialIds: current.map((k) => k.credentialId),
            }
          : null,
        maxPasskeys: MAX_PASSKEYS,
        notice: NOTICE_KEYS.has(notice) ? notice : undefined,
        error: ERROR_KEYS.has(error) ? error : undefined,
      }),
    );
  });

  // Adding a passkey: options (JSON), then the answer (form).

  router.post('/account/passkeys/options', enabledOnly, limiter, async (req, res) => {
    const acct = await guard(req, res, { json: true, fresh: true });
    if (!acct) return;
    if (!isAccountUsable(acct.user)) return void res.status(403).json({ error: 'inactive' });
    const out = await registrationOptions(pool, config, {
      binding: `register:${acct.user.id}:${acct.sid}`,
      user: {
        id: acct.user.id,
        email: acct.user.email,
        displayName: acct.user.display_name || acct.user.email,
      },
    });
    if (!out.ok) return void res.status(400).json({ error: 'limit' });
    res.json(out.options);
  });

  router.post('/account/passkeys', enabledOnly, form, async (req, res) => {
    const acct = await guard(req, res, { json: false, fresh: true });
    if (!acct) return;
    if (!isAccountUsable(acct.user)) return void res.redirect(303, page);
    const result = await verifyRegistration(pool, config, {
      binding: `register:${acct.user.id}:${acct.sid}`,
      user: {
        id: acct.user.id,
        email: acct.user.email,
        displayName: acct.user.display_name || acct.user.email,
      },
      response: req.body?.response,
      name: req.body?.name,
    });
    if (!result.ok) {
      const key =
        result.reason === 'limit'
          ? 'passkeys_limit'
          : result.reason === 'exists'
            ? 'passkey_exists'
            : 'passkeys_err_add';
      return void res.redirect(303, `${page}?error=${key}`);
    }
    await audit(pool, {
      actorUserId: acct.user.id,
      action: 'account_passkey_added',
      targetType: 'user',
      targetId: acct.user.id,
      ip: req.ip ?? null,
      details: { passkey: result.passkeyId },
    });
    noticeMail(acct, 'added', req);
    res.redirect(303, `${page}?notice=passkeys_notice_added`);
  });

  // Renaming and removing a passkey: only the person's own, and only with a fresh proof.

  router.post('/account/passkeys/:id/rename', enabledOnly, form, async (req, res) => {
    const acct = await guard(req, res, { json: false, fresh: true });
    if (!acct) return;
    const id = String(req.params.id);
    if (!(await renamePasskey(pool, acct.user.id, id, req.body?.name))) {
      return void res.redirect(303, page);
    }
    await audit(pool, {
      actorUserId: acct.user.id,
      action: 'account_passkey_renamed',
      targetType: 'user',
      targetId: acct.user.id,
      ip: req.ip ?? null,
      details: { passkey: id },
    });
    res.redirect(303, `${page}?notice=passkeys_notice_renamed`);
  });

  router.post('/account/passkeys/:id/remove', enabledOnly, form, async (req, res) => {
    const acct = await guard(req, res, { json: false, fresh: true });
    if (!acct) return;
    const id = String(req.params.id);
    if (!(await removePasskey(pool, acct.user.id, id))) return void res.redirect(303, page);
    await audit(pool, {
      actorUserId: acct.user.id,
      action: 'account_passkey_removed',
      targetType: 'user',
      targetId: acct.user.id,
      ip: req.ip ?? null,
      details: { passkey: id },
    });
    noticeMail(acct, 'removed', req);
    res.redirect(303, `${page}?notice=passkeys_notice_removed`);
  });

  // Proving it is you again with a passkey (the email route is the existing /account/verify).

  router.post('/account/passkeys/verify/options', enabledOnly, limiter, async (req, res) => {
    const acct = await guard(req, res, { json: true, fresh: false });
    if (!acct) return;
    const has = (await listPasskeys(pool, acct.user.id)).some(
      (k) => k.rpId === config.passkeys.rpId,
    );
    if (!has) return void res.status(400).json({ error: 'no_passkey' });
    res.json(
      await signinOptions(pool, config, {
        binding: `verify:${acct.user.id}:${acct.sid}`,
        purpose: 'verify',
        userId: acct.user.id,
      }),
    );
  });

  router.post('/account/passkeys/verify', enabledOnly, limiter, form, async (req, res) => {
    const acct = await guard(req, res, { json: false, fresh: false });
    if (!acct) return;
    const result = await verifySignin(pool, config, {
      binding: `verify:${acct.user.id}:${acct.sid}`,
      purpose: 'verify',
      userId: acct.user.id,
      response: req.body?.response,
    });
    if (!result.ok) {
      await audited(req, 'passkey_failed', { reason: result.reason });
      return void res.redirect(303, `${page}?error=passkey_failed`);
    }
    markFresh({ config, setCookie, seal }, res, acct.user.id);
    res.redirect(303, page);
  });
}
