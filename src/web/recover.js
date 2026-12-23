import { createHmac, randomUUID } from 'node:crypto';
import express from 'express';
import { audit } from '../audit.js';
import { checkRegistration, recoveryRegistrationOptions } from '../passkeys.js';
import {
  endRecoveredSessions,
  findOpenRecoveryLink,
  recoveryTokenHash,
  useRecoveryLink,
} from '../recovery.js';
import { deriveSubkey } from '../oidc/keys.js';
import { recordSignIn } from '../oidc/loginActivity.js';
import { pickLocale } from '../i18n.js';
import { errorPage } from './pages.js';
import { inviteInvalidPage, invitationNotFoundPage } from './invitePages.js';
import { recoverPasskeyPage, recoverStartPage } from './recoverPages.js';
import { rateLimit } from './rateLimit.js';
import { passkeyPageCsp, refusedAsCrossSite } from './security.js';
import { parseCookies, seal, unseal } from './sealed.js';
import { startAccountSession } from './accountSession.js';
import { sameToken } from './invite.js';
import { tokenPageGuards } from './tokenPageGuards.js';

/**
 * The public recovery pages, /recover/:token (docs/invitations-plan.md, phase 4). A person who has
 * lost their passkey device uses a link a leader gave them. Using it replaces their passkeys. The
 * flow mirrors /invite/:token: the first page uses nothing, a sealed cookie scoped to <base>/recover
 * holds the link id and a random id, the passkey answer is checked before anything is used, and
 * every unusable link gives the one invalid page. Routes answer 404 while INVITES_ENABLED is off.
 */

const COOKIE_RECOVER = 'tunnus_recover';
const FLOW_MS = 30 * 60 * 1000;

/**
 * The CSRF token of the passkey form and its options request, bound to the random id in the flow
 * cookie, so a form from another page cannot be used with this cookie.
 * @param {{ keyEncryptionSecret: string }} config
 * @param {string} rid
 */
export function recoverCsrf(config, rid) {
  return createHmac('sha256', deriveSubkey(config.keyEncryptionSecret, 'recover-csrf'))
    .update(rid)
    .digest('hex');
}

/**
 * @param {{ config: any, pool: import('pg').Pool, getProvider?: () => any }} deps
 * @returns {import('express').Router}
 */
export function createRecoverRouter({ config, pool, getProvider }) {
  const router = express.Router();
  const form = express.urlencoded({ extended: false });
  const base = config.basePath;
  const origin = new URL(config.issuer).origin;
  const secret = config.keyEncryptionSecret;
  const on = () => config.invites?.enabled === true;
  const secure = config.issuer.startsWith('https:');
  const limiter = rateLimit({
    capacity: 300,
    windowMs: 60_000,
    retentionMs: 60_000,
    key: (/** @type {any} */ req) => req.ip,
  });

  /** @param {any} req */
  const ctxOf = (req) => ({ config, locale: pickLocale(req, config.defaultLocale) });

  tokenPageGuards(router, {
    prefix: '/recover',
    limiter,
    on,
    notFound: (req) => invitationNotFoundPage(ctxOf(req), base),
  });

  /** @param {any} res @param {string} value */
  const setFlowCookie = (res, value) =>
    res.cookie(COOKIE_RECOVER, value, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: `${base}/recover`,
      maxAge: FLOW_MS,
    });
  /** @param {any} res */
  const clearFlowCookie = (res) =>
    res.clearCookie(COOKIE_RECOVER, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: `${base}/recover`,
    });

  /**
   * The sealed flow of this browser for this link, or null.
   * @param {any} req
   * @param {string} token
   * @returns {{ linkId: string, rid: string } | null}
   */
  function flowOf(req, token) {
    const raw = parseCookies(String(req.headers.cookie ?? ''))[COOKIE_RECOVER];
    const flow = unseal(secret, 'recover-flow', raw);
    if (
      !flow ||
      typeof flow.linkId !== 'string' ||
      typeof flow.rid !== 'string' ||
      flow.tokenHash !== recoveryTokenHash(config, token)
    ) {
      return null;
    }
    return { linkId: flow.linkId, rid: flow.rid };
  }

  /** @param {any} req @param {any} res */
  const invalid = (req, res) => {
    clearFlowCookie(res);
    res.status(404).send(inviteInvalidPage(ctxOf(req)));
  };

  /** @param {{ linkId: string, rid: string }} flow */
  const bindingOf = (flow) => `recover:${flow.linkId}:${flow.rid}`;

  const optionsUrl = (/** @type {string} */ token) =>
    `${config.issuer}/recover/${token}/passkey/options`;

  /** The first page. Nothing is used or stored. */
  router.get('/recover/:token', async (req, res) => {
    const token = String(req.params.token);
    const link = await findOpenRecoveryLink(pool, config, token);
    if (!link) return void invalid(req, res);
    res.send(recoverStartPage(ctxOf(req), { basePath: base, token, name: link.name }));
  });

  /** "Continue": sets the flow cookie and goes to the passkey page. Nothing is used yet. */
  router.post('/recover/:token', form, async (req, res) => {
    const token = String(req.params.token);
    if (refusedAsCrossSite(req, origin)) return void res.status(403).send(errorPage(ctxOf(req)));
    const link = await findOpenRecoveryLink(pool, config, token);
    if (!link) return void invalid(req, res);
    setFlowCookie(
      res,
      seal(secret, 'recover-flow', {
        linkId: link.id,
        rid: randomUUID(),
        tokenHash: recoveryTokenHash(config, token),
        exp: Date.now() + FLOW_MS,
      }),
    );
    res.redirect(303, `${base}/recover/${token}/passkey`);
  });

  /** The passkey page. Needs the flow cookie for this link. */
  router.get('/recover/:token/passkey', async (req, res) => {
    const token = String(req.params.token);
    const flow = flowOf(req, token);
    if (!flow) return void res.redirect(303, `${base}/recover/${token}`);
    const link = await findOpenRecoveryLink(pool, config, token);
    if (!link || link.id !== flow.linkId) return void invalid(req, res);
    res.set('Content-Security-Policy', passkeyPageCsp(config, [optionsUrl(token)]));
    res.send(
      recoverPasskeyPage(ctxOf(req), {
        issuer: config.issuer,
        basePath: base,
        token,
        csrf: recoverCsrf(config, flow.rid),
      }),
    );
  });

  /** The options for the new passkey. JSON, with the CSRF token in a header. */
  router.post('/recover/:token/passkey/options', async (req, res) => {
    const token = String(req.params.token);
    if (refusedAsCrossSite(req, origin)) return void res.status(403).json({ error: 'forbidden' });
    const flow = flowOf(req, token);
    if (!flow) return void res.status(403).json({ error: 'invalid' });
    const sent = req.get('X-CSRF-Token');
    if (!sameToken(recoverCsrf(config, flow.rid), sent)) {
      return void res.status(403).json({ error: 'csrf' });
    }
    const link = await findOpenRecoveryLink(pool, config, token);
    if (!link || link.id !== flow.linkId) return void res.status(404).json({ error: 'invalid' });
    const options = await recoveryRegistrationOptions(pool, config, {
      binding: bindingOf(flow),
      userId: link.userId,
      name: link.name || 'Account',
    });
    res.json(options);
  });

  /**
   * The passkey answer. The answer is checked first; only then is the link used, in one
   * transaction (useRecoveryLink). A failed answer uses nothing.
   */
  router.post('/recover/:token/passkey', form, async (req, res) => {
    const token = String(req.params.token);
    const ctx = ctxOf(req);
    if (refusedAsCrossSite(req, origin)) return void res.status(403).send(errorPage(ctx));
    const flow = flowOf(req, token);
    if (!flow) return void res.redirect(303, `${base}/recover/${token}`);
    const link = await findOpenRecoveryLink(pool, config, token);
    if (!link || link.id !== flow.linkId) return void invalid(req, res);
    if (!sameToken(recoverCsrf(config, flow.rid), req.body?.csrf)) {
      return void res.status(403).send(errorPage(ctx));
    }
    /** @param {string} error */
    const retry = (error) => {
      res.set('Content-Security-Policy', passkeyPageCsp(config, [optionsUrl(token)]));
      res.status(400).send(
        recoverPasskeyPage(ctx, {
          issuer: config.issuer,
          basePath: base,
          token,
          csrf: recoverCsrf(config, flow.rid),
          error,
        }),
      );
    };

    const checked = await checkRegistration(pool, config, {
      binding: bindingOf(flow),
      purpose: 'recover',
      expectUser: link.userId,
      response: req.body?.response,
    });
    if (!checked.ok) {
      await audit(pool, {
        action: 'passkey_failed',
        ip: req.ip ?? null,
        details: { reason: checked.reason, flow: 'recover' },
      });
      return void retry('invite_passkey_failed');
    }

    const used = await useRecoveryLink(
      { pool, config },
      { token, linkId: link.id, userId: link.userId, check: checked.check, ip: req.ip ?? null },
    );
    if (!used.ok) {
      if (used.reason === 'exists') return void retry('passkey_exists');
      return void invalid(req, res);
    }
    clearFlowCookie(res);
    await endRecoveredSessions({ pool, config, getProvider }, used.ended);
    await recordSignIn(pool, link.userId);
    startAccountSession(config, res, link.userId);
    res.redirect(303, `${base}/account`);
  });

  return router;
}
