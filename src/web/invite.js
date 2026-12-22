import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { loadUser } from '../accounts.js';
import { audit } from '../audit.js';
import { cleanName, NAME_MAX_CHARS } from '../inviteRules.js';
import { tokenHash } from '../invitations.js';
import { findOpenInvitation, joinWithPasskey } from '../inviteJoin.js';
import { pickLocale } from '../i18n.js';
import { checkRegistration, newAccountRegistrationOptions } from '../passkeys.js';
import { deriveSubkey } from '../oidc/keys.js';
import { errorPage } from './pages.js';
import {
  invitationNotFoundPage,
  inviteInvalidPage,
  invitePasskeyPage,
  inviteStartPage,
} from './invitePages.js';
import { rateLimit } from './rateLimit.js';
import { passkeyPageCsp, refusedAsCrossSite } from './security.js';
import { parseCookies, seal, unseal } from './sealed.js';
import {
  COOKIE_INVITE_ACCEPT,
  COOKIE_SESSION,
  setAccountCookie,
  startAccountSession,
} from './accountSession.js';

/**
 * The public invitation pages, /invite/:token (docs/invitations-plan.md, phase 3). A person who has
 * no account makes one here with a passkey. Nothing is used or stored by the first page. Every
 * answer for a link that cannot be used is the same page (inviteInvalidPage), so the page never says
 * which reason it was. The routes answer 404 while INVITES_ENABLED is off.
 *
 * The browser's own state is one sealed cookie, `tunnus_invite`, scoped to <base>/invite: the new
 * user id, the user handle, the name and the link's hash. It lasts 30 minutes and is cleared when
 * the join ends. A person with an account uses the account pages instead (src/web/account.js,
 * /account/join), because the account cookie is scoped to <base>/account and never reaches here.
 */

const COOKIE_FLOW = 'tunnus_invite';
const FLOW_MS = 30 * 60 * 1000;
const ACCEPT_MS = 15 * 60 * 1000;

/**
 * The CSRF token of the passkey form and its options request. It is bound to the new user id in
 * the sealed cookie, so a form from another page cannot be used with this cookie.
 * @param {{ keyEncryptionSecret: string }} config
 * @param {string} userId
 */
export function inviteCsrf(config, userId) {
  return createHmac('sha256', deriveSubkey(config.keyEncryptionSecret, 'invite-csrf'))
    .update(userId)
    .digest('hex');
}

/**
 * @param {string} expected
 * @param {unknown} sent
 */
function sameToken(expected, sent) {
  if (typeof sent !== 'string' || sent.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(sent), Buffer.from(expected));
}

/**
 * @param {{ config: any, pool: import('pg').Pool }} deps
 * @returns {import('express').Router}
 */
export function createInviteRouter({ config, pool }) {
  const router = express.Router();
  const form = express.urlencoded({ extended: false });
  const base = config.basePath;
  const origin = new URL(config.issuer).origin;
  const secret = config.keyEncryptionSecret;
  const on = () => config.invites?.enabled === true;
  const secure = config.issuer.startsWith('https:');
  // A group that joins together on one network sends about five requests a person, so this is
  // generous. The token has 256 bits of entropy: the limit slows nothing that matters for guessing.
  const limiter = rateLimit({
    capacity: 300,
    windowMs: 60_000,
    retentionMs: 60_000,
    key: (/** @type {any} */ req) => req.ip,
  });

  /** @param {any} req */
  const ctxOf = (req) => ({ config, locale: pickLocale(req, config.defaultLocale) });

  router.use('/invite', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });
  router.use('/invite', limiter);
  router.use(
    '/invite',
    (/** @type {any} */ req, /** @type {any} */ res, /** @type {any} */ next) => {
      if (on()) return next();
      res.status(404).send(invitationNotFoundPage(ctxOf(req), base));
    },
  );

  /**
   * @param {any} res
   * @param {string} value
   */
  const setFlowCookie = (res, value) =>
    res.cookie(COOKIE_FLOW, value, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: `${base}/invite`,
      maxAge: FLOW_MS,
    });
  /** @param {any} res */
  const clearFlowCookie = (res) =>
    res.clearCookie(COOKIE_FLOW, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: `${base}/invite`,
    });

  /**
   * The sealed flow of this browser, for this link, or null: wrong link, expired, or no cookie.
   * @param {any} req
   * @param {string} token
   * @returns {{ userId: string, handle: string, name: string } | null}
   */
  function flowOf(req, token) {
    const raw = parseCookies(String(req.headers.cookie ?? ''))[COOKIE_FLOW];
    const flow = unseal(secret, 'invite-flow', raw);
    if (
      !flow ||
      typeof flow.userId !== 'string' ||
      typeof flow.handle !== 'string' ||
      typeof flow.name !== 'string' ||
      flow.tokenHash !== tokenHash(config, token)
    ) {
      return null;
    }
    return { userId: flow.userId, handle: flow.handle, name: flow.name };
  }

  /**
   * The person whose account session this browser carries, or null.
   * @param {any} req
   */
  const sessionUserId = (req) =>
    unseal(
      secret,
      'account-session',
      parseCookies(String(req.headers.cookie ?? ''))[COOKIE_SESSION],
    )?.userId ?? null;

  /** @param {any} req @param {any} res */
  const invalid = (req, res) => {
    clearFlowCookie(res);
    res.status(404).send(inviteInvalidPage(ctxOf(req)));
  };

  const passkeyUrls = (/** @type {string} */ token) => ({
    options: `${config.issuer}/invite/${token}/passkey/options`,
    action: `${base}/invite/${token}/passkey`,
  });

  /** The first page, for a link that is open. Nothing is used or stored. */
  router.get('/invite/:token', async (req, res) => {
    const token = String(req.params.token);
    const ctx = ctxOf(req);
    const inv = await findOpenInvitation(pool, config, token);
    if (!inv) return void invalid(req, res);
    const { rows } = await pool.query('SELECT display_name FROM users WHERE id = $1', [
      inv.inviterId,
    ]);
    res.send(
      inviteStartPage(ctx, {
        basePath: base,
        token,
        inviter: rows[0]?.display_name ?? null,
        purpose: inv.purpose,
        groups: inv.groups.map((/** @type {any} */ g) => ({
          name: g.name,
          description: g.description || g.name,
        })),
        minAge: config.invites.minAge,
        maxUses: inv.maxUses,
        accountInactiveDays: config.invites.accountInactiveDays,
        accountDeleteDays: config.invites.accountDeleteDays,
        controller: config.controller?.name ?? '',
        privacyUrl: config.brand.privacyNoticeUrl || `${config.issuer}/privacy`,
      }),
    );
  });

  /** The name and the age box. Then the passkey page. */
  router.post('/invite/:token', form, async (req, res) => {
    const token = String(req.params.token);
    const ctx = ctxOf(req);
    if (refusedAsCrossSite(req, origin)) return void res.status(403).send(errorPage(ctx));
    const inv = await findOpenInvitation(pool, config, token);
    if (!inv) return void invalid(req, res);

    const name = cleanName(req.body?.name);
    const ageOk = config.invites.minAge === 0 || req.body?.age_ok === 'yes';
    const error =
      name.length === 0 || Array.from(name).length > NAME_MAX_CHARS
        ? 'invite_err_name'
        : !ageOk
          ? 'invite_err_age'
          : undefined;
    if (error) {
      const { rows } = await pool.query('SELECT display_name FROM users WHERE id = $1', [
        inv.inviterId,
      ]);
      return void res.status(400).send(
        inviteStartPage(ctx, {
          basePath: base,
          token,
          inviter: rows[0]?.display_name ?? null,
          purpose: inv.purpose,
          groups: inv.groups.map((/** @type {any} */ g) => ({
            name: g.name,
            description: g.description || g.name,
          })),
          minAge: config.invites.minAge,
          maxUses: inv.maxUses,
          accountInactiveDays: config.invites.accountInactiveDays,
          accountDeleteDays: config.invites.accountDeleteDays,
          controller: config.controller?.name ?? '',
          privacyUrl: config.brand.privacyNoticeUrl || `${config.issuer}/privacy`,
          name: String(req.body?.name ?? '').slice(0, 200),
          error,
        }),
      );
    }

    setFlowCookie(
      res,
      seal(secret, 'invite-flow', {
        userId: randomUUID(),
        handle: randomBytes(32).toString('base64url'),
        name,
        tokenHash: tokenHash(config, token),
        exp: Date.now() + FLOW_MS,
      }),
    );
    res.redirect(303, `${base}/invite/${token}/passkey`);
  });

  /** "I already have an account": a cookie for the account pages, then /account/join. */
  router.post('/invite/:token/existing', form, async (req, res) => {
    const token = String(req.params.token);
    if (refusedAsCrossSite(req, origin)) return void res.status(403).send(errorPage(ctxOf(req)));
    if (!(await findOpenInvitation(pool, config, token))) return void invalid(req, res);
    setAccountCookie(
      config,
      res,
      COOKIE_INVITE_ACCEPT,
      seal(secret, 'invite-accept', { token, exp: Date.now() + ACCEPT_MS }),
      ACCEPT_MS / 1000,
    );
    res.redirect(303, `${base}/account/join`);
  });

  /** The passkey page. Needs the flow cookie for this link. */
  router.get('/invite/:token/passkey', async (req, res) => {
    const token = String(req.params.token);
    const flow = flowOf(req, token);
    if (!flow) return void res.redirect(303, `${base}/invite/${token}`);
    if (!(await findOpenInvitation(pool, config, token))) return void invalid(req, res);
    if (await loadUser(pool, flow.userId)) return void invalid(req, res);
    const urls = passkeyUrls(token);
    res.set('Content-Security-Policy', passkeyPageCsp(config, [urls.options]));
    res.send(
      invitePasskeyPage(ctxOf(req), {
        issuer: config.issuer,
        basePath: base,
        token,
        csrf: inviteCsrf(config, flow.userId),
      }),
    );
  });

  /** The options for the passkey. JSON, with the CSRF token in a header. */
  router.post('/invite/:token/passkey/options', async (req, res) => {
    const token = String(req.params.token);
    if (refusedAsCrossSite(req, origin)) return void res.status(403).json({ error: 'forbidden' });
    const flow = flowOf(req, token);
    if (!flow) return void res.status(403).json({ error: 'invalid' });
    if (!sameToken(inviteCsrf(config, flow.userId), req.get('X-CSRF-Token'))) {
      return void res.status(403).json({ error: 'csrf' });
    }
    if (!(await findOpenInvitation(pool, config, token))) {
      return void res.status(404).json({ error: 'invalid' });
    }
    const options = await newAccountRegistrationOptions(pool, config, {
      binding: `invite:${flow.userId}`,
      handle: flow.handle,
      name: flow.name,
    });
    res.json(options);
  });

  /**
   * The passkey answer: the new account, its passkey and its join in one transaction, then the
   * account session as a passkey sign-in makes it, and the welcome page.
   */
  router.post('/invite/:token/passkey', form, async (req, res) => {
    const token = String(req.params.token);
    const ctx = ctxOf(req);
    if (refusedAsCrossSite(req, origin)) return void res.status(403).send(errorPage(ctx));
    const flow = flowOf(req, token);
    if (!flow) return void res.redirect(303, `${base}/invite/${token}`);
    if (!sameToken(inviteCsrf(config, flow.userId), req.body?.csrf)) {
      return void res.status(403).send(errorPage(ctx));
    }
    const session = sessionUserId(req);
    // The same cookie again after the account exists: the account page if this browser is signed in
    // to it, otherwise the same page as any other unusable link.
    if (await loadUser(pool, flow.userId)) {
      clearFlowCookie(res);
      if (session === flow.userId) return void res.redirect(303, `${base}/account`);
      return void invalid(req, res);
    }
    const urls = passkeyUrls(token);
    /** @param {string} error */
    const retry = (error) => {
      res.set('Content-Security-Policy', passkeyPageCsp(config, [urls.options]));
      res.status(400).send(
        invitePasskeyPage(ctx, {
          issuer: config.issuer,
          basePath: base,
          token,
          csrf: inviteCsrf(config, flow.userId),
          error,
        }),
      );
    };

    const checked = await checkRegistration(pool, config, {
      binding: `invite:${flow.userId}`,
      purpose: 'invite',
      expectUser: null,
      response: req.body?.response,
    });
    if (!checked.ok) {
      await audit(pool, {
        action: 'passkey_failed',
        ip: req.ip ?? null,
        details: { reason: checked.reason, flow: 'invite' },
      });
      return void retry('invite_passkey_failed');
    }

    const joined = await joinWithPasskey(
      { pool, config },
      {
        token,
        userId: flow.userId,
        handle: flow.handle,
        name: flow.name,
        check: checked.check,
        minAge: config.invites.minAge > 0 ? config.invites.minAge : null,
        ip: req.ip ?? null,
      },
    );
    if (!joined.ok) {
      if (joined.reason === 'exists') return void retry('passkey_exists');
      if (joined.reason === 'used' && session === flow.userId) {
        clearFlowCookie(res);
        return void res.redirect(303, `${base}/account`);
      }
      return void invalid(req, res);
    }
    clearFlowCookie(res);
    startAccountSession(config, res, flow.userId);
    res.redirect(303, `${base}/account/welcome`);
  });

  return router;
}
