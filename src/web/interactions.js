import { randomUUID } from 'node:crypto';
import express from 'express';
import { audit } from '../audit.js';
import { dispatchSessionBackchannelLogouts } from '../oidc/backchannel.js';
import {
  createUser,
  findUserByEmail,
  isAccountUsable,
  isAgentAddress,
  loadAgentGroupLabels,
  loadUser,
} from '../accounts.js';
import { isReservedAgentEmail } from '../agentRules.js';
import { mayOwnAgents } from '../agents.js';
import { rememberAgentReturn } from './agentReturn.js';
import { clientAcceptsAgents, requestedResources } from '../oidc/agentAccess.js';
import { continueAsAgentsFor, continueAsRefusal } from '../continueAs.js';
import {
  agentSignInProblem,
  consumeApprovedAgentLogin,
  deriveAgentCode,
  clientLabelOf,
  ensureAgentLogin,
  formatAgentCode,
  readAgentLogin,
} from '../agentLogins.js';
import { consume, getVerified, issueCode, verifyCode, verifyLink } from '../codes.js';
import { displayNameFromEmail } from '../displayName.js';
import { isValidEmail } from '../emailAddress.js';
import { createSignupRule } from '../emailRules.js';
import { pickLocale, t } from '../i18n.js';
import { needsEmailReverify, signinOptions, verifySignin } from '../passkeys.js';
import {
  deleteLoginChallenge,
  getLoginChallenge,
  isTotpEligible,
  saveLoginChallenge,
  verifyUserTotp,
} from '../totp.js';
import {
  codePage,
  continueAsConsentPage,
  agentLoginCodePage,
  agentLoginExpiredPage,
  agentLoginMessagePage,
  agentRefusedPage,
  identityPage,
  consentPage,
  continuePage,
  emailPage,
  errorPage,
  linkCodePage,
  linkConfirmPage,
  linkInvalidPage,
  logoutDonePage,
  namePage,
} from './pages.js';
import { rateLimit } from './rateLimit.js';
import { passkeyPageCsp, refusedAsCrossSite } from './security.js';

/**
 * Send a mail without waiting for it. A failure is audited with the error name only: provider
 * error text can contain the recipient address, and audit details must not hold one.
 * @param {import('pg').Pool} pool
 * @param {{ ip: string | null, kind: string, send: () => Promise<void> }} p
 */
export function sendInBackground(pool, { ip, kind, send }) {
  void (async () => {
    try {
      await send();
    } catch (err) {
      const name = /** @type {any} */ (err)?.name;
      const error = typeof name === 'string' ? name : 'Error';
      await audit(pool, { action: 'mail_error', ip, details: { kind, error } }).catch(() => {});
    }
  })();
}

/**
 * End-user interaction pages: email, code, link, name, account choice and consent.
 * @param {{ config: import('../config.js').Config, pool: import('pg').Pool, getProvider: () => any, mailer: import('../mail.js').Mailer }} deps
 */
export function createInteractionRouter({ config, pool, getProvider, mailer }) {
  const router = express.Router();
  const signUpRule = createSignupRule({ allow: config.signupAllow, deny: config.signupDeny });
  // The agent placeholder domain is never a sign-up address.
  const canSignUp = (/** @type {string} */ email) =>
    !isReservedAgentEmail(email) && signUpRule(email);
  /**
   * May a sign-in or sign-up code go to this address? A person's usable account, or a new address
   * that may sign up and that no agent holds. An agent's own address never gets a code (it can
   * never sign in with it), and the answer looks the same as for any other refused address.
   * @param {string} email
   * @param {Record<string, any> | undefined} user findUserByEmail's result (persons only)
   */
  const codeMayBeSent = async (email, user) => {
    if (user) return isAccountUsable(user);
    return canSignUp(email) && !(await isAgentAddress(pool, email));
  };
  const form = express.urlencoded({ extended: false });
  const anonLimiter = rateLimit({
    capacity: config.limits?.anonymousPerIpPerMinute ?? 30,
    windowMs: 60_000,
    retentionMs: (config.limits?.anonymousIpRetentionSeconds ?? 60) * 1000,
    key: (req) => req.ip,
  });
  // Requests for an agent sign-in code, per IP (docs/agent-accounts-plan.md, phase 4).
  const agentLimiter = rateLimit({
    capacity: 20,
    windowMs: 60_000,
    retentionMs: (config.limits?.anonymousIpRetentionSeconds ?? 60) * 1000,
    key: (req) => req.ip,
  });
  // Choices of an agent to continue as, per IP (docs/agent-accounts-plan.md, phase 5).
  const continueAsLimiter = rateLimit({
    capacity: config.limits?.continueAsPerIpPerMinute ?? 20,
    windowMs: 60_000,
    retentionMs: (config.limits?.anonymousIpRetentionSeconds ?? 60) * 1000,
    key: (req) => req.ip,
  });
  // Own bucket for the passkey routes (docs/passkeys-plan.md).
  const passkeyLimiter = rateLimit({
    capacity: 60,
    windowMs: 60_000,
    retentionMs: 60_000,
    key: (req) => req.ip,
  });
  const passkeysOn = () => config.passkeys?.enabled === true;
  /** The passkey routes are answered 404 while PASSKEYS_ENABLED is off. */
  const passkeysEnabledOnly = (
    /** @type {any} */ _req,
    /** @type {any} */ res,
    /** @type {any} */ next,
  ) => {
    if (passkeysOn()) return next();
    res.sendStatus(404);
  };
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  /** @param {string | undefined} clientId */
  async function allowAnonymousFor(clientId) {
    if (!clientId) return false;
    const client = await getProvider().Client.find(clientId);
    return Boolean(client?.allow_anonymous);
  }

  /**
   * True when the account is an agent and the interaction's client does not accept agents. No
   * client (for example a lost interaction) counts as a refusal.
   * @param {Record<string, any> | undefined} user a loadUser result
   * @param {Record<string, any> | undefined} params the interaction's params
   */
  async function refusesAgent(user, params) {
    if (user?.account_type !== 'agent') return false;
    const client = params?.client_id
      ? await getProvider().Client.find(String(params.client_id))
      : undefined;
    return !clientAcceptsAgents({
      client,
      resources: requestedResources({ params }),
      agents: config.agents,
    });
  }

  /**
   * The "Sign in as an agent" button is offered only when the feature is on and the interaction's
   * client accepts agents (for this interaction's resources).
   * @param {any} d the interaction's details
   */
  async function agentSignInAllowed(d) {
    if (!config.agents?.enabled || !d?.params?.client_id) return false;
    const client = await getProvider().Client.find(String(d.params.client_id));
    return clientAcceptsAgents({
      client,
      resources: requestedResources({ params: d.params }),
      agents: config.agents,
    });
  }

  /** @param {any} d */
  async function agentActionFor(d) {
    return (await agentSignInAllowed(d)) ? `${base(d.uid)}/agent` : undefined;
  }

  /**
   * The owner's session as the interaction began with it, when it still exists for the same
   * account (the provider checks this for every interaction read). Its login time decides max_age.
   * @param {any} d the interaction details
   * @returns {Promise<{ accountId: string, loginTs: number | undefined } | undefined>}
   */
  async function ownerSessionOf(d) {
    const uid = d?.session?.uid;
    const accountId = d?.session?.accountId;
    if (!uid || !accountId) return undefined;
    const stored = await getProvider().Session.findByUid(String(uid));
    if (!stored || stored.accountId !== accountId) return undefined;
    return { accountId, loginTs: stored.loginTs };
  }

  /**
   * What a finished agent choice records, as finishLogin records an agent's own sign-in: the agent's
   * last login, and the audit trail with the owner as the actor of the approval.
   * @param {any} req
   * @param {string} ownerId
   * @param {string} agentId
   * @param {string} clientId
   */
  async function recordAgentChoice(req, ownerId, agentId, clientId) {
    await pool.query(
      'UPDATE users SET last_login_at = now(), inactive_warned_at = NULL WHERE id = $1',
      [agentId],
    );
    await audit(pool, {
      actorUserId: ownerId,
      action: 'user.agent_login_approved',
      targetType: 'user',
      targetId: agentId,
      ip: req.ip ?? null,
      details: { client_id: clientId, via: 'continue_as' },
    });
    await audit(pool, {
      actorUserId: agentId,
      action: 'signin_agent',
      targetType: 'user',
      targetId: agentId,
      ip: req.ip ?? null,
      details: { via: 'continue_as' },
    });
  }

  /** @param {any} req */
  const ctxOf = (req) => ({ config, locale: pickLocale(req, config.defaultLocale) });
  /** @param {string} uid */
  const base = (uid) => `${config.basePath}/interaction/${uid}`;
  /**
   * @param {any} req
   * @param {any} res
   */
  const details = async (req, res) => {
    try {
      return await getProvider().interactionDetails(req, res);
    } catch {
      return undefined;
    }
  };
  /**
   * @param {any} res
   * @param {any} req
   */
  const expired = (req, res) => res.status(400).send(linkInvalidPage(ctxOf(req)));

  /**
   * The sign-in email page, for every place it is shown: the anonymous action, the agent sign-in
   * button when the client accepts agents, and the passkey block (with its content security
   * policy) when passkeys are on.
   * @param {any} req
   * @param {any} res
   * @param {any} d the interaction details
   * @param {{ error?: string, passkeyError?: string, anonymous?: boolean, status?: number }} [opts]
   */
  async function sendEmailPage(
    req,
    res,
    d,
    { error, passkeyError, anonymous = true, status = 200 } = {},
  ) {
    const anonymousAction =
      anonymous && (await allowAnonymousFor(d.params.client_id))
        ? `${base(d.uid)}/anonymous`
        : undefined;
    /** @type {import('./pages.js').PasskeySigninOptions | undefined} */
    let passkey;
    if (passkeysOn()) {
      const optionsUrl = `${config.issuer}/interaction/${d.uid}/passkey/options`;
      passkey = {
        optionsUrl,
        action: `${config.issuer}/interaction/${d.uid}/passkey`,
        error: passkeyError,
      };
      res.set('Content-Security-Policy', passkeyPageCsp(config, [optionsUrl]));
    }
    const agentAction = await agentActionFor(d);
    res.status(status).send(
      emailPage(ctxOf(req), `${base(d.uid)}/email`, error, {
        anonymousAction,
        agentAction,
        passkey,
      }),
    );
  }

  /**
   * Finish the login step for an existing user.
   * @param {any} req
   * @param {any} res
   * @param {string} userId
   * @param {string} [action]
   * @param {{ emailVerified?: boolean }} [opts]
   */
  async function finishLogin(req, res, userId, action = 'signin', opts = {}) {
    // Defence in depth: the login policy already refuses an agent at a client that does not accept
    // agents. Nothing here may finish such a login, whatever the caller did.
    const agentUser = await loadUser(pool, userId);
    if (agentUser?.account_type === 'agent') {
      const d = await details(req, res);
      if (!d) return expired(req, res);
      if (await refusesAgent(agentUser, d.params)) {
        return void res
          .status(403)
          .send(agentRefusedPage(ctxOf(req), { otherAction: `${base(d.uid)}/other` }));
      }
    }
    if (opts.emailVerified) {
      await pool.query(
        `UPDATE users
            SET last_login_at = now(),
                inactive_warned_at = NULL,
                last_email_verified_at = now(),
                totp_failed_attempts = 0,
                totp_locked_until = NULL
          WHERE id = $1`,
        [userId],
      );
    } else {
      await pool.query(
        'UPDATE users SET last_login_at = now(), inactive_warned_at = NULL WHERE id = $1',
        [userId],
      );
    }
    await audit(pool, {
      actorUserId: userId,
      action,
      targetType: 'user',
      targetId: userId,
      ip: req.ip,
    });
    await getProvider().interactionFinished(
      req,
      res,
      { login: { accountId: userId } },
      { mergeWithLastSubmission: false },
    );
  }

  /**
   * A code or link was accepted: sign in, or ask new users for a display name.
   * @param {any} req
   * @param {any} res
   * @param {string} uid
   * @param {string} email
   */
  async function afterVerified(req, res, uid, email) {
    const user = await findUserByEmail(pool, email);
    if (user && isAccountUsable(user)) {
      const verified = await getVerified(pool, uid);
      if (verified) await consume(pool, verified.id);
      await deleteLoginChallenge(pool, uid);
      return finishLogin(req, res, user.id, 'signin', { emailVerified: true });
    }
    if (user || !canSignUp(email) || (await isAgentAddress(pool, email))) {
      return expired(req, res);
    }
    res.redirect(303, `${base(uid)}/name`);
  }

  /**
   * @param {any} req
   * @param {string} uid
   * @param {string} email
   * @param {'login' | 'signup'} purpose
   * @param {import('../i18n.js').Locale} locale
   */
  async function issueAndSendEmailCode(req, uid, email, purpose, locale) {
    const issued = await issueCode(pool, {
      secret: config.keyEncryptionSecret,
      limits: config.limits,
      email,
      uid,
      ip: req.ip ?? null,
      purpose,
    });
    if (issued.ok) {
      const link = `${config.issuer}/interaction/${uid}/link/${issued.linkToken}`;
      // Not awaited: the response must not reveal whether a mail was sent.
      sendInBackground(pool, {
        ip: req.ip ?? null,
        kind: 'sign_in_code',
        send: () => mailer.sendCode(email, issued.code, link, locale),
      });
    } else {
      await audit(pool, {
        action: 'rate_limited',
        ip: req.ip,
        details: { reason: issued.reason },
      });
    }
  }

  /**
   * The identity step (docs/agent-accounts-plan.md, "Sign-in 2"). Shows the person's own rights and
   * the agents they may continue as, with each agent's groups.
   * @param {any} req
   * @param {any} res
   * @param {any} d the interaction details
   */
  async function sendIdentityPage(req, res, d) {
    const owner = await ownerSessionOf(d);
    if (!owner) return expired(req, res);
    const client = d.params?.client_id
      ? await getProvider().Client.find(String(d.params.client_id))
      : undefined;
    const offered = await continueAsAgentsFor(pool, {
      agents: config.agents,
      client,
      params: d.params,
      ownerId: owner.accountId,
      loginTs: owner.loginTs,
    });
    const label = clientLabelOf(String(d.params.client_id), client);
    const ownerUser = await loadUser(pool, owner.accountId);
    const agentsWithLabels = [];
    for (const a of offered) {
      agentsWithLabels.push({
        id: a.id,
        name: a.name,
        groups: (await loadAgentGroupLabels(pool, a.id, owner.accountId)).map((label) => ({
          label,
        })),
      });
    }
    const resources = requestedResources({ params: d.params }).map((r) => {
      try {
        const u = new URL(r);
        return `${u.host}${u.pathname.replace(/\/+$/, '')}`;
      } catch {
        return r;
      }
    });
    res.send(
      identityPage(ctxOf(req), {
        selfAction: `${base(d.uid)}/self`,
        agentAction: `${base(d.uid)}/as-agent`,
        createAgentUrl:
          (await mayOwnAgents(pool, owner.accountId, { config })) === null
            ? `${base(d.uid)}/create-agent`
            : undefined,
        otherAction: `${base(d.uid)}/other`,
        clientName: label.name,
        ownerName: ownerUser?.display_name || ownerUser?.email || '',
        host: label.host,
        resource: resources.length ? resources.join(', ') : null,
        agents: agentsWithLabels,
      }),
    );
  }

  // "Create a new agent" from the identity step: remember this sign-in for 10 minutes, then open the
  // agent form on the account page. The form returns to this step (src/web/agentReturn.js).
  router.get('/interaction/:uid/create-agent', async (req, res) => {
    const d = await details(req, res);
    if (!d || d.prompt?.name !== 'identity') return expired(req, res);
    const owner = await ownerSessionOf(d);
    if (!owner || (await mayOwnAgents(pool, owner.accountId, { config })) !== null) {
      return void res.status(403).send(errorPage(ctxOf(req)));
    }
    rememberAgentReturn(config, res, { uid: String(d.uid), ownerId: owner.accountId });
    res.redirect(303, `${config.basePath}/account/agents`);
  });

  router.get('/interaction/:uid', async (req, res) => {
    const d = await details(req, res);
    if (!d) return expired(req, res);
    const ctx = ctxOf(req);
    if (d.prompt.name === 'identity') return void (await sendIdentityPage(req, res, d));
    if (d.prompt.name === 'login') {
      if (d.prompt.reasons?.includes('agent_client_refused')) {
        return void res
          .status(403)
          .send(agentRefusedPage(ctx, { otherAction: `${base(d.uid)}/other` }));
      }
      const anonymousAction = (await allowAnonymousFor(d.params.client_id))
        ? `${base(d.uid)}/anonymous`
        : undefined;
      const agentAction = await agentActionFor(d);
      const forceLogin = String(d.params.prompt ?? '')
        .split(' ')
        .includes('login');
      if (d.session?.accountId && !forceLogin) {
        const user = await loadUser(pool, d.session.accountId);
        if (user && isAccountUsable(user) && (await refusesAgent(user, d.params))) {
          return void res
            .status(403)
            .send(agentRefusedPage(ctx, { otherAction: `${base(d.uid)}/other` }));
        }
        if (user && isAccountUsable(user)) {
          return void res.send(
            continuePage(ctx, {
              continueAction: `${base(d.uid)}/continue`,
              otherAction: `${base(d.uid)}/other`,
              logoutAction: `${base(d.uid)}/logout`,
              anonymousAction,
              agentAction,
              name: user.display_name || user.email || '',
              email: user.email ?? '',
            }),
          );
        }
      }
      return void (await sendEmailPage(req, res, d));
    }
    const client = await getProvider().Client.find(d.params.client_id);
    const scopes = String(d.params.scope ?? '')
      .split(' ')
      .filter(Boolean);
    res.send(
      consentPage(ctx, `${base(d.uid)}/confirm`, client?.clientName ?? d.params.client_id, scopes),
    );
  });

  router.post(
    '/interaction/:uid/passkey/options',
    passkeysEnabledOnly,
    passkeyLimiter,
    async (req, res) => {
      if (refusedAsCrossSite(req, new URL(config.issuer).origin)) {
        return void res.status(403).json({ error: 'forbidden' });
      }
      const d = await details(req, res);
      if (!d || d.prompt?.name !== 'login') return void res.status(400).json({ error: 'expired' });
      res.json(await signinOptions(pool, config, { binding: `signin:${d.uid}` }));
    },
  );

  router.post(
    '/interaction/:uid/passkey',
    passkeysEnabledOnly,
    passkeyLimiter,
    form,
    async (req, res) => {
      if (refusedAsCrossSite(req, new URL(config.issuer).origin)) {
        return void res.status(403).send(errorPage(ctxOf(req)));
      }
      const d = await details(req, res);
      if (!d || d.prompt?.name !== 'login') return expired(req, res);
      const result = await verifySignin(pool, config, {
        binding: `signin:${d.uid}`,
        purpose: 'signin',
        response: req.body?.response,
      });
      /** @param {string} reason */
      const failed = async (reason) => {
        await audit(pool, { action: 'passkey_failed', ip: req.ip ?? null, details: { reason } });
        return sendEmailPage(req, res, d, { passkeyError: 'passkey_failed', status: 400 });
      };
      if (!result.ok) return void (await failed(result.reason));
      // The same answer for a disabled account as for an unknown passkey.
      const user = await loadUser(pool, result.userId);
      // An agent never gets a sign-in code, so it is refused here like an inactive account.
      if (!user || !isAccountUsable(user) || user.account_type !== 'person')
        return void (await failed('inactive'));

      const { rows } = await pool.query(
        'SELECT email, last_email_verified_at FROM users WHERE id = $1',
        [user.id],
      );
      const ctx = ctxOf(req);
      if (needsEmailReverify(rows[0] ?? {}, config)) {
        // One emailed code first; the /code route finishes the sign-in.
        await saveLoginChallenge(pool, d.uid, user.email);
        await issueAndSendEmailCode(req, d.uid, user.email, 'login', ctx.locale);
        return void res.send(
          codePage(ctx, `${base(d.uid)}/code`, undefined, {
            resendAction: `${base(d.uid)}/resend`,
            messageKey: 'passkey_reverify_prompt',
          }),
        );
      }
      await deleteLoginChallenge(pool, d.uid);
      await finishLogin(req, res, user.id, 'signin_passkey');
    },
  );

  router.post('/interaction/:uid/continue', form, async (req, res) => {
    const d = await details(req, res);
    if (!d?.session?.accountId) return expired(req, res);
    // Disabling a user ends its sessions, but a session that outlived the change must not sign in.
    const user = await loadUser(pool, d.session.accountId);
    if (!user || !isAccountUsable(user)) return expired(req, res);
    if (await refusesAgent(user, d.params)) {
      return void res
        .status(403)
        .send(agentRefusedPage(ctxOf(req), { otherAction: `${base(d.uid)}/other` }));
    }
    await finishLogin(req, res, user.id, 'signin_continue');
  });

  /**
   * Remove the active browser session from storage and detach it from the current interaction.
   * @param {any} d
   */
  async function clearBrowserSession(d) {
    const sessionUid = d?.session?.uid;
    const sessionCookie = d?.session?.cookie;
    if (sessionUid || sessionCookie) {
      await pool.query(
        "DELETE FROM oidc_payloads WHERE type = 'Session' AND (uid = $1 OR id = $2)",
        [sessionUid ?? '', sessionCookie ?? ''],
      );
    }
    if (d?.uid) {
      await pool.query(
        "UPDATE oidc_payloads SET payload = payload - 'session' WHERE type = 'Interaction' AND (id = $1 OR uid = $1)",
        [d.uid],
      );
    }
  }

  router.post('/interaction/:uid/other', form, async (req, res) => {
    const d = await details(req, res);
    if (!d) return expired(req, res);
    await clearBrowserSession(d);
    await sendEmailPage(req, res, d);
  });

  // Agent sign-in (docs/agent-accounts-plan.md, phase 4). The agent's browser asks for a code; the
  // owner approves it in their own browser; this browser's next GET finishes the sign-in.
  router.post('/interaction/:uid/agent', agentLimiter, form, async (req, res) => {
    const d = await details(req, res);
    if (!d) return expired(req, res);
    if (!(await agentSignInAllowed(d))) return void res.status(403).send(errorPage(ctxOf(req)));
    await ensureAgentLogin(pool, {
      secret: config.keyEncryptionSecret,
      uid: d.uid,
      clientId: String(d.params.client_id),
      resources: requestedResources({ params: d.params }),
    });
    res.redirect(303, `${base(d.uid)}/agent`);
  });

  router.get('/interaction/:uid/agent', async (req, res) => {
    const ctx = ctxOf(req);
    const d = await details(req, res);
    if (!d) return expired(req, res);
    const agentPath = `${base(d.uid)}/agent`;
    if (!(await agentSignInAllowed(d))) {
      return void res
        .status(403)
        .send(agentRefusedPage(ctx, { otherAction: `${base(d.uid)}/other` }));
    }
    const login = await readAgentLogin(pool, d.uid);
    if (login?.state === 'pending') {
      return void res.send(
        agentLoginCodePage(ctx, {
          code: formatAgentCode(deriveAgentCode(config.keyEncryptionSecret, login.request_id)),
          approvalUrl: `${config.issuer}/account/agents/approve`,
          clientName: clientLabelOf(
            d.params.client_id,
            await getProvider().Client.find(d.params.client_id),
          ).name,
          continueAction: agentPath,
        }),
      );
    }
    if (login?.state === 'approved') {
      // The checks run right before the sign-in, and the request is used up either way, so a
      // refresh stops once the answer is shown.
      const problem = await agentSignInProblem(pool, {
        agents: config.agents,
        agentId: String(login.approved_agent_id),
        client: await getProvider().Client.find(login.client_id),
        resources: login.resources,
      });
      const agentId = await consumeApprovedAgentLogin(pool, d.uid);
      if (!agentId) {
        return void res.status(400).send(agentLoginExpiredPage(ctx, { newCodeAction: agentPath }));
      }
      if (problem === 'client_refused') {
        return void res
          .status(403)
          .send(agentRefusedPage(ctx, { otherAction: `${base(d.uid)}/other` }));
      }
      if (problem) {
        return void res.status(403).send(
          agentLoginMessagePage(ctx, {
            title: t(ctx.locale, 'agent_login_unusable_title'),
            body: t(ctx.locale, 'agent_login_unusable_body'),
            otherAction: `${base(d.uid)}/other`,
          }),
        );
      }
      return finishLogin(req, res, agentId, 'signin_agent');
    }
    return void res.status(400).send(agentLoginExpiredPage(ctx, { newCodeAction: agentPath }));
  });

  // The person chooses their own rights at the identity step. The merge keeps the login result, so
  // the sign-in goes on to consent and does not ask for the login again.
  router.post('/interaction/:uid/self', form, async (req, res) => {
    const ctx = ctxOf(req);
    if (refusedAsCrossSite(req, new URL(config.issuer).origin)) {
      return void res.status(403).send(errorPage(ctx));
    }
    const d = await details(req, res);
    if (!d || d.prompt?.name !== 'identity') return expired(req, res);
    const owner = await ownerSessionOf(d);
    if (!owner) return expired(req, res);
    const user = await loadUser(pool, owner.accountId);
    if (!user || user.account_type !== 'person' || !isAccountUsable(user)) {
      return expired(req, res);
    }
    await getProvider().interactionFinished(
      req,
      res,
      { identity: { self: owner.accountId } },
      { mergeWithLastSubmission: true },
    );
  });

  // Continue as one of the owner's agents (docs/agent-accounts-plan.md, phase 5). The owner's session
  // is not touched: the choice is a separate result key, and the resume uses a throwaway session
  // (src/oidc/provider.js). Every check runs again at the resume. A non-first-party client shows the
  // consent step first; its Allow posts here again with confirm=1.
  router.post('/interaction/:uid/as-agent', continueAsLimiter, form, async (req, res) => {
    const ctx = ctxOf(req);
    if (refusedAsCrossSite(req, new URL(config.issuer).origin)) {
      return void res.status(403).send(errorPage(ctx));
    }
    const d = await details(req, res);
    if (!d || !['login', 'identity'].includes(String(d.prompt?.name))) return expired(req, res);
    const owner = await ownerSessionOf(d);
    const agentId = String(req.body?.agent ?? '');
    const client = d.params?.client_id
      ? await getProvider().Client.find(String(d.params.client_id))
      : undefined;
    // One answer for every refusal (another person's or an unknown agent, a paused agent, a client
    // that refuses agents), so the form does not show which one it was.
    const refusal = owner
      ? await continueAsRefusal(pool, {
          agents: config.agents,
          client,
          params: d.params,
          ownerId: owner.accountId,
          loginTs: owner.loginTs,
          agentId,
        })
      : 'owner_session';
    if (refusal || !owner) {
      return void res.status(400).send(
        agentLoginMessagePage(ctx, {
          title: t(ctx.locale, 'agent_login_unusable_title'),
          body: t(ctx.locale, 'continue_as_refused'),
          otherAction: `${base(d.uid)}/other`,
        }),
      );
    }
    if (req.body?.confirm !== '1' && !client?.first_party) {
      const agent = await loadUser(pool, agentId);
      return void res.send(
        continueAsConsentPage(ctx, {
          confirmAction: `${base(d.uid)}/as-agent`,
          cancelAction: `${base(d.uid)}/confirm/abort`,
          agentId,
          agentName: agent?.display_name ?? '',
          clientName: clientLabelOf(String(d.params.client_id), client).name,
          scopes: String(d.params.scope ?? '')
            .split(' ')
            .filter(Boolean),
        }),
      );
    }
    await recordAgentChoice(req, owner.accountId, agentId, String(d.params.client_id));
    await getProvider().interactionFinished(
      req,
      res,
      { agent: { accountId: agentId, consented: true }, consent: {} },
      { mergeWithLastSubmission: false },
    );
  });

  router.post('/interaction/:uid/anonymous', anonLimiter, form, async (req, res) => {
    const d = await details(req, res);
    if (!d) return expired(req, res);
    if (!(await allowAnonymousFor(d.params.client_id))) {
      return void res.status(403).send(errorPage(ctxOf(req)));
    }
    const accountId = `anon:${randomUUID()}`;
    await audit(pool, {
      actorUserId: null,
      action: 'signin_anonymous',
      targetType: 'client',
      targetId: d.params.client_id,
      ip: null,
      details: { anonymous: true },
    });
    await getProvider().interactionFinished(
      req,
      res,
      { anonymous: { accountId, amr: ['anonymous'] } },
      { mergeWithLastSubmission: false },
    );
  });

  router.post('/interaction/:uid/logout', form, async (req, res) => {
    const d = await details(req, res);
    if (!d) return expired(req, res);
    if (d.session?.accountId) {
      await dispatchSessionBackchannelLogouts({
        config,
        pool,
        getProvider,
        userId: d.session.accountId,
        authorizations: d.session.authorizations,
      }).catch(() => undefined);
    }
    await clearBrowserSession(d);
    await pool.query(
      "DELETE FROM oidc_payloads WHERE type = 'Interaction' AND (id = $1 OR uid = $1)",
      [d.uid],
    );
    res.send(logoutDonePage(ctxOf(req)));
  });

  router.post('/interaction/:uid/email', form, async (req, res) => {
    const d = await details(req, res);
    if (!d) return expired(req, res);
    const ctx = ctxOf(req);
    const email = String(req.body.email ?? '')
      .trim()
      .toLowerCase();
    if (!isValidEmail(email))
      return void (await sendEmailPage(req, res, d, { error: 'invalid_email', anonymous: false }));

    await saveLoginChallenge(pool, d.uid, email);
    const user = await findUserByEmail(pool, email);
    const allowed = await codeMayBeSent(email, user);
    const totpReady =
      allowed && isTotpEligible(user, { reverifyDays: config.totpEmailReverifyDays });
    // The response is the same whether or not a code is sent, to avoid account enumeration.
    if (allowed && !totpReady) {
      await issueAndSendEmailCode(req, d.uid, email, user ? 'login' : 'signup', ctx.locale);
    }
    const isTotpUser = Boolean(user && user.totp_enabled_at);
    const messageKey = isTotpUser && !totpReady ? 'reverify_email_prompt' : undefined;
    res.send(
      codePage(ctx, `${base(d.uid)}/code`, undefined, {
        resendAction: `${base(d.uid)}/resend`,
        messageKey,
      }),
    );
  });

  router.post('/interaction/:uid/resend', form, async (req, res) => {
    const d = await details(req, res);
    if (!d) return expired(req, res);
    const email = await getLoginChallenge(pool, d.uid);
    if (!email) return expired(req, res);
    const ctx = ctxOf(req);
    const user = await findUserByEmail(pool, email);
    const allowed = await codeMayBeSent(email, user);
    if (allowed) {
      await issueAndSendEmailCode(req, d.uid, email, user ? 'login' : 'signup', ctx.locale);
    }
    res.send(
      codePage(ctx, `${base(d.uid)}/code`, undefined, {
        resendAction: `${base(d.uid)}/resend`,
        messageKey: 'code_sent',
      }),
    );
  });

  router.post('/interaction/:uid/code', form, async (req, res) => {
    const d = await details(req, res);
    if (!d) return expired(req, res);
    const code = String(req.body.code ?? '');
    const result = await verifyCode(pool, config.keyEncryptionSecret, d.uid, code);
    if (result.ok) {
      return void (await afterVerified(req, res, d.uid, result.email));
    }

    const challengeEmail = await getLoginChallenge(pool, d.uid);
    if (challengeEmail) {
      const totp = await verifyUserTotp(pool, {
        secret: config.keyEncryptionSecret,
        email: challengeEmail,
        code,
        reverifyDays: config.totpEmailReverifyDays,
      });
      if (totp.ok) {
        await pool.query(
          'UPDATE email_codes SET consumed_at = now() WHERE interaction_uid = $1 AND consumed_at IS NULL',
          [d.uid],
        );
        await deleteLoginChallenge(pool, d.uid);
        return void (await finishLogin(req, res, totp.userId, 'signin_totp'));
      }
      if (totp.reason === 'reverify_required') {
        return void res.status(400).send(
          codePage(ctxOf(req), `${base(d.uid)}/code`, 'reverify_email_required', {
            resendAction: `${base(d.uid)}/resend`,
            messageKey: 'reverify_email_prompt',
          }),
        );
      }
      if (totp.reason !== 'not_eligible') {
        const failure = /** @type {{ reason: string, userId?: string, locked?: boolean }} */ (totp);
        await audit(pool, {
          actorUserId: failure.userId,
          action: failure.locked ? 'totp_locked' : 'totp_failed',
          targetType: 'user',
          targetId: failure.userId,
          ip: req.ip,
          details: { reason: failure.reason },
        });
        return void res.status(400).send(
          codePage(ctxOf(req), `${base(d.uid)}/code`, 'invalid_code', {
            resendAction: `${base(d.uid)}/resend`,
          }),
        );
      }
    }

    await audit(pool, { action: 'code_failed', ip: req.ip, details: { locked: result.locked } });
    return void res.status(400).send(
      codePage(ctxOf(req), `${base(d.uid)}/code`, 'invalid_code', {
        resendAction: `${base(d.uid)}/resend`,
      }),
    );
  });

  // Mail scanners prefetch links, so GET never signs anyone in.
  router.get('/interaction/:uid/link/:token', async (req, res) => {
    const ctx = ctxOf(req);
    const d = await details(req, res);
    const link = await verifyLink(
      pool,
      config.keyEncryptionSecret,
      req.params.uid,
      req.params.token,
      { consume: false },
    );
    if (!link.ok) return void res.status(400).send(linkInvalidPage(ctx));
    if (d && d.uid === req.params.uid) return void res.send(linkConfirmPage(ctx, req.originalUrl));
    res.send(linkCodePage(ctx, link.code));
  });

  router.post('/interaction/:uid/link/:token', async (req, res) => {
    const d = await details(req, res);
    if (!d || d.uid !== req.params.uid) return expired(req, res);
    const link = await verifyLink(pool, config.keyEncryptionSecret, d.uid, req.params.token, {
      consume: true,
    });
    if (!link.ok) {
      await audit(pool, { action: 'code_failed', ip: req.ip, details: { via: 'link' } });
      return expired(req, res);
    }
    await afterVerified(req, res, d.uid, link.email);
  });

  router.get('/interaction/:uid/name', async (req, res) => {
    const d = await details(req, res);
    const verified = d && (await getVerified(pool, d.uid));
    if (!d || !verified) return expired(req, res);
    res.send(namePage(ctxOf(req), `${base(d.uid)}/name`, displayNameFromEmail(verified.email)));
  });

  router.post('/interaction/:uid/name', form, async (req, res) => {
    const d = await details(req, res);
    const verified = d && (await getVerified(pool, d.uid));
    if (!d || !verified) return expired(req, res);
    if (
      !canSignUp(verified.email) ||
      (await findUserByEmail(pool, verified.email)) ||
      (await isAgentAddress(pool, verified.email))
    )
      return expired(req, res);
    const name =
      String(req.body.name ?? '')
        .trim()
        .slice(0, 100) || displayNameFromEmail(verified.email);
    let id;
    try {
      id = await createUser(pool, verified.email, config.defaultGroups, name);
    } catch (err) {
      // Two requests for one address both passed the check above; the unique constraint decides.
      if (/** @type {any} */ (err)?.code === '23505') return expired(req, res);
      throw err;
    }
    await consume(pool, verified.id);
    await deleteLoginChallenge(pool, d.uid);
    await finishLogin(req, res, id, 'signup', { emailVerified: true });
  });

  router.post('/interaction/:uid/confirm', form, async (req, res) => {
    const d = await details(req, res);
    if (!d) return expired(req, res);
    const { prompt, params, session } = d;
    const grant = d.grantId
      ? await getProvider().Grant.find(d.grantId)
      : new (getProvider().Grant)({ accountId: session.accountId, clientId: params.client_id });
    if (prompt.details.missingOIDCScope)
      grant.addOIDCScope(prompt.details.missingOIDCScope.join(' '));
    if (prompt.details.missingOIDCClaims) grant.addOIDCClaims(prompt.details.missingOIDCClaims);
    if (prompt.details.missingResourceScopes) {
      for (const [resource, resourceScopes] of Object.entries(
        prompt.details.missingResourceScopes,
      )) {
        grant.addResourceScope(resource, /** @type {string[]} */ (resourceScopes).join(' '));
      }
    }
    const grantId = await grant.save();
    await getProvider().interactionFinished(
      req,
      res,
      { consent: { grantId } },
      { mergeWithLastSubmission: true },
    );
  });

  router.post('/interaction/:uid/confirm/abort', form, async (req, res) => {
    await getProvider().interactionFinished(
      req,
      res,
      { error: 'access_denied', error_description: 'The user denied the request' },
      { mergeWithLastSubmission: false },
    );
  });

  return router;
}
