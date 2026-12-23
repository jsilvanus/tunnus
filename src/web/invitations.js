import { randomBytes } from 'node:crypto';
import { isAccountUsable } from '../accounts.js';
import { needsSecondPasskey } from '../passkeys.js';
import { mayAddUserEmail } from '../userEmail.js';
import { t } from '../i18n.js';
import { qrDataUrl } from '../qr.js';
import {
  createInvitation,
  getInvitation,
  InviteError,
  listGiveableGroups,
  listInvitations,
  mayInvite,
  revokeInvitation,
  tokenHash,
} from '../invitations.js';
import {
  approveJoin,
  findOpenInvitation,
  joinExisting,
  listPendingJoinsFor,
  membersOfInvitation,
  rejectJoin,
} from '../inviteJoin.js';
import { errorPage } from './pages.js';
import { sendAccountLogin } from './passkeys.js';
import {
  invitationDetailPage,
  invitationNotFoundPage,
  invitationResultPage,
  invitationVerifyPage,
  invitationsPage,
  inviteInvalidPage,
  joinDonePage,
  joinPage,
  welcomePage,
} from './invitePages.js';
import { refusedAsCrossSite } from './security.js';
import { parseCookies, unseal as unsealSecret } from './sealed.js';
import { clearAccountCookie, COOKIE_INVITE_ACCEPT } from './accountSession.js';
import { registerPeopleRoutes } from './recoverPeople.js';

/**
 * The leader's invitation pages (docs/invitations-plan.md, phase 2): /account/invitations. Every
 * route answers 404 while INVITES_ENABLED is off, and redirects to /account for a person who may
 * not invite. Registered on the account router after the agent guard, so an agent never reaches it.
 */

/** How long the form's one-time id stays valid. */
const FORM_MS = 30 * 60 * 1000;

/** Notice and error keys a redirect may carry. They are translated on the page, never echoed. */
const NOTICE_KEYS = new Set([
  'invitations_notice_revoked',
  'invitations_notice_repeat',
  'invitations_notice_approved',
  'invitations_notice_rejected',
]);
const ERROR_KEYS = new Set([
  'invitations_err_form',
  'invitations_err_join_forbidden',
  'invitations_err_join_decided',
]);

/** @type {Record<string, string>} */
const ERROR_KEY_BY_CODE = {
  invalid_request: 'invitations_err_invalid',
  group_not_giveable: 'invitations_err_groups',
  limit_reached: 'invitations_err_limit',
  forbidden: 'invitations_err_forbidden',
};

/**
 * @typedef {{
 *   config: import('../config.js').Config,
 *   pool: import('pg').Pool,
 *   form: import('express').RequestHandler,
 *   resolveAccount: (req: any, res: any) => Promise<any>,
 *   ctxOf: (req: any) => { config: any, locale: any },
 *   csrfOk: (sid: string, sent: unknown) => boolean,
 *   seal: (purpose: string, value: unknown) => string,
 *   unseal: (purpose: string, raw: string | undefined) => any,
 *   hasFreshProof: (req: any, acct: any) => boolean,
 * }} InvitationRouteDeps
 */

/**
 * @param {any} router
 * @param {InvitationRouteDeps} deps
 */
export function registerInvitationRoutes(router, deps) {
  const { config, pool, form, resolveAccount, ctxOf, csrfOk, seal, unseal, hasFreshProof } = deps;
  const base = config.basePath;
  const origin = new URL(config.issuer).origin;
  const listPath = `${base}/account/invitations`;
  const store = { pool, config };

  /** A new one-time id for the form, sealed with its expiry. */
  const newFormToken = () =>
    seal('invite-form', { id: randomBytes(16).toString('base64url'), exp: Date.now() + FORM_MS });

  // Feature off: every route is a 404, before anything else is looked at.
  router.use(
    '/account/invitations',
    (/** @type {any} */ req, /** @type {any} */ res, /** @type {any} */ next) => {
      if (config.invites?.enabled === true) return next();
      res.status(404).send(invitationNotFoundPage(ctxOf(req), base));
    },
  );

  /**
   * The leader's session and rights. Null after the redirect when the person may not invite.
   * @param {any} req
   * @param {any} res
   */
  async function leaderOf(req, res) {
    const acct = await resolveAccount(req, res);
    if (!acct || !(await mayInvite(pool, acct.user.id, config))) {
      res.redirect(303, `${base}/account`);
      return null;
    }
    return acct;
  }

  /**
   * The POST order: session, same origin, CSRF token, then the rights. Null after the answer.
   * @param {any} req
   * @param {any} res
   */
  async function leaderPost(req, res) {
    const acct = await leaderOf(req, res);
    if (!acct) return null;
    if (refusedAsCrossSite(req, new URL(config.issuer).origin)) {
      res.status(403).send(errorPage(ctxOf(req)));
      return null;
    }
    if (!csrfOk(acct.sid, req.body?.csrf)) {
      res.status(403).send(errorPage(ctxOf(req)));
      return null;
    }
    return acct;
  }

  /**
   * @param {string | undefined} raw
   * @param {'notice' | 'error'} name
   */
  const allowedKey = (raw, name) => {
    const allowed = name === 'notice' ? NOTICE_KEYS : ERROR_KEYS;
    return typeof raw === 'string' && allowed.has(raw) ? raw : undefined;
  };

  /**
   * What the list page shows: the groups the leader may give, their invitations, and the form.
   * @param {any} req
   * @param {any} acct
   * @param {{ purpose: string, groupIds: string[], maxUses: string, days: string }} values
   * @param {string} formToken
   * @param {{ notice?: string, error?: string }} [extra] translation keys
   */
  async function listPageData(req, acct, values, formToken, extra = {}) {
    const ctx = ctxOf(req);
    return {
      basePath: base,
      csrf: acct.csrf,
      formToken,
      groups: await listGiveableGroups(pool, acct.user.id, config),
      invitations: await listInvitations(store, acct.user.id),
      pending: await listPendingJoinsFor(store, acct.user.id),
      values,
      maxUsesLimit: config.invites.maxUses,
      defaultDays: config.invites.defaultDays,
      maxDays: config.invites.maxDays,
      notice: extra.notice ? t(ctx.locale, extra.notice) : undefined,
      error: extra.error ? t(ctx.locale, extra.error) : undefined,
    };
  }

  router.get('/account/invitations', async (/** @type {any} */ req, /** @type {any} */ res) => {
    const acct = await leaderOf(req, res);
    if (!acct) return;
    const ctx = ctxOf(req);
    const values = {
      purpose: '',
      groupIds: [],
      maxUses: '1',
      days: String(config.invites.defaultDays),
    };
    const notice = allowedKey(req.query.notice, 'notice');
    const error = allowedKey(req.query.error, 'error');
    res.send(
      invitationsPage(
        ctx,
        await listPageData(req, acct, values, newFormToken(), {
          notice,
          error,
        }),
      ),
    );
  });

  router.post(
    '/account/invitations',
    form,
    async (/** @type {any} */ req, /** @type {any} */ res) => {
      const acct = await leaderPost(req, res);
      if (!acct) return;
      const ctx = ctxOf(req);
      // Making a link needs a fresh proof: a passkey, or an emailed code (see account.js).
      if (!hasFreshProof(req, acct) && !acct.freshEmail) {
        return void res.send(
          invitationVerifyPage(ctx, {
            basePath: base,
            csrf: acct.csrf,
            hasEmail: acct.user.email !== null,
            passkeysOn: config.passkeys?.enabled === true,
          }),
        );
      }
      const formData = unseal('invite-form', req.body?.form);
      if (!formData || typeof formData.id !== 'string') {
        return void res.redirect(303, `${listPath}?error=invitations_err_form`);
      }
      const rawGroups = req.body.groups;
      const values = {
        purpose: String(req.body.purpose ?? ''),
        groupIds:
          rawGroups === undefined
            ? []
            : Array.isArray(rawGroups)
              ? rawGroups.map(String)
              : [String(rawGroups)],
        maxUses: String(req.body.max_uses ?? ''),
        days: String(req.body.days ?? ''),
      };
      try {
        const made = await createInvitation(store, acct.user.id, {
          purpose: values.purpose,
          groupIds: values.groupIds,
          maxUses: values.maxUses,
          days: values.days,
          formId: formData.id,
          ip: req.ip ?? null,
        });
        // The link is shown once, here. A reload of this page is a repeat post and is refused below.
        const link = `${config.issuer}/invite/${made.token}`;
        return void res.send(
          invitationResultPage(ctx, {
            basePath: base,
            link,
            qr: qrDataUrl(link),
            purpose: made.purpose,
            groups: made.groups,
          }),
        );
      } catch (err) {
        if (!(err instanceof InviteError)) throw err;
        if (err.code === 'duplicate_form') {
          return void res.redirect(303, `${listPath}?notice=invitations_notice_repeat`);
        }
        if (err.code === 'forbidden') return void res.status(403).send(errorPage(ctx));
        // Nothing was made, so the same form (and its id) can be sent again.
        const key = ERROR_KEY_BY_CODE[err.code] ?? 'invitations_err_invalid';
        return void res
          .status(400)
          .send(
            invitationsPage(
              ctx,
              await listPageData(req, acct, values, String(req.body.form), { error: key }),
            ),
          );
      }
    },
  );

  // People who may be recovered or reactivated (docs/invitations-plan.md, phase 4). Registered before
  // the /:id route, which would otherwise take "people" for an invitation id.
  registerPeopleRoutes(router, {
    config,
    pool,
    form,
    ctxOf,
    leaderOf,
    leaderPost,
    hasFreshProof,
  });

  router.get('/account/invitations/:id', async (/** @type {any} */ req, /** @type {any} */ res) => {
    const acct = await leaderOf(req, res);
    if (!acct) return;
    try {
      const invitation = await getInvitation(store, acct.user.id, String(req.params.id));
      // Only the joins this leader may decide; the link's own joins are among them when they may.
      const pending = (await listPendingJoinsFor(store, acct.user.id)).filter(
        (j) => j.invitationId === String(invitation.id),
      );
      const members = await membersOfInvitation(store, acct.user.id, String(invitation.id));
      res.send(
        invitationDetailPage(ctxOf(req), {
          basePath: base,
          csrf: acct.csrf,
          invitation,
          pending,
          members,
        }),
      );
    } catch (err) {
      if (err instanceof InviteError && err.status === 404) {
        return void res.status(404).send(invitationNotFoundPage(ctxOf(req), base));
      }
      throw err;
    }
  });

  router.post(
    '/account/invitations/:id/revoke',
    form,
    async (/** @type {any} */ req, /** @type {any} */ res) => {
      const acct = await leaderPost(req, res);
      if (!acct) return;
      try {
        await revokeInvitation(store, acct.user.id, String(req.params.id), {
          ip: req.ip ?? null,
        });
        res.redirect(303, `${listPath}?notice=invitations_notice_revoked`);
      } catch (err) {
        if (err instanceof InviteError && err.status === 404) {
          return void res.status(404).send(invitationNotFoundPage(ctxOf(req), base));
        }
        throw err;
      }
    },
  );

  // Approving and rejecting a join by name (docs/invitations-plan.md, phase 3). The same checks as
  // for making a link, and the decision is checked again in inviteJoin.js (mayGiveAll).
  /**
   * @param {any} req
   * @param {any} res
   * @param {'approve' | 'reject'} kind
   */
  async function decideJoinRoute(req, res, kind) {
    const acct = await leaderPost(req, res);
    if (!acct) return;
    if (!hasFreshProof(req, acct) && !acct.freshEmail) {
      return void res.send(
        invitationVerifyPage(ctxOf(req), {
          basePath: base,
          csrf: acct.csrf,
          hasEmail: acct.user.email !== null,
          passkeysOn: config.passkeys?.enabled === true,
          intro: 'invitations_verify_approve',
        }),
      );
    }
    try {
      if (kind === 'approve') {
        await approveJoin(store, acct.user.id, String(req.params.joinId), { ip: req.ip ?? null });
      } else {
        await rejectJoin(store, acct.user.id, String(req.params.joinId), { ip: req.ip ?? null });
      }
      const notice =
        kind === 'approve' ? 'invitations_notice_approved' : 'invitations_notice_rejected';
      res.redirect(303, `${listPath}?notice=${notice}`);
    } catch (err) {
      if (!(err instanceof InviteError)) throw err;
      if (err.status === 404)
        return void res.status(404).send(invitationNotFoundPage(ctxOf(req), base));
      const key =
        err.status === 403 ? 'invitations_err_join_forbidden' : 'invitations_err_join_decided';
      res.redirect(303, `${listPath}?error=${key}`);
    }
  }

  router.post(
    '/account/invitations/joins/:joinId/approve',
    form,
    (/** @type {any} */ req, /** @type {any} */ res) => decideJoinRoute(req, res, 'approve'),
  );
  router.post(
    '/account/invitations/joins/:joinId/reject',
    form,
    (/** @type {any} */ req, /** @type {any} */ res) => decideJoinRoute(req, res, 'reject'),
  );

  // Accepting a link with an account that already exists (docs/invitations-plan.md, phase 3). The
  // offer is the sealed cookie /invite/:token/existing sets; it is cleared whatever the answer.

  /** @param {any} req @returns {string | null} the link's token, from the offer cookie */
  const offeredToken = (req) =>
    unsealSecret(
      config.keyEncryptionSecret,
      'invite-accept',
      parseCookies(String(req.headers.cookie ?? ''))[COOKIE_INVITE_ACCEPT],
    )?.token ?? null;

  /** @param {string | null | undefined} id */
  const inviterName = async (id) => {
    if (!id) return null;
    const { rows } = await pool.query('SELECT display_name FROM users WHERE id = $1', [id]);
    return rows[0]?.display_name ?? null;
  };

  /** @param {any} ctx */
  const invitesOff = (ctx) => config.invites?.enabled !== true && invitationNotFoundPage(ctx, base);

  router.get('/account/join', async (/** @type {any} */ req, /** @type {any} */ res) => {
    const ctx = ctxOf(req);
    const off = invitesOff(ctx);
    if (off) return void res.status(404).send(off);
    const acct = await resolveAccount(req, res);
    if (!acct) return void sendAccountLogin(res, config, ctx);
    // Every answer below except the join page ends the offer, so the cookie is cleared there.
    // Otherwise a finished offer keeps sending /account to this page for 15 minutes.
    const token = offeredToken(req);
    if (!token) {
      clearAccountCookie(config, res, COOKIE_INVITE_ACCEPT);
      return void res.redirect(303, `${base}/account`);
    }
    if (acct.user.pending_approval) {
      clearAccountCookie(config, res, COOKIE_INVITE_ACCEPT);
      return void res.redirect(303, `${base}/account/welcome`);
    }
    if (!isAccountUsable(acct.user)) {
      clearAccountCookie(config, res, COOKIE_INVITE_ACCEPT);
      return void res.status(404).send(inviteInvalidPage(ctx));
    }
    const { rows: prior } = await pool.query(
      `SELECT j.state FROM invitations i
         JOIN invitation_joins j ON j.invitation_id = i.id
        WHERE i.token_hash = $1 AND j.user_id = $2`,
      [tokenHash(config, token), acct.user.id],
    );
    if (prior[0]) {
      clearAccountCookie(config, res, COOKIE_INVITE_ACCEPT);
      return void res.send(joinDonePage(ctx, { basePath: base, state: 'already' }));
    }
    const inv = await findOpenInvitation(pool, config, token);
    if (!inv) {
      clearAccountCookie(config, res, COOKIE_INVITE_ACCEPT);
      return void res.status(404).send(inviteInvalidPage(ctx));
    }
    res.send(
      joinPage(ctx, {
        basePath: base,
        csrf: acct.csrf,
        inviter: await inviterName(inv.inviterId),
        purpose: inv.purpose,
        groups: inv.groups.map((g) => ({ name: g.name, description: g.description || g.name })),
        maxUses: inv.maxUses,
      }),
    );
  });

  router.post('/account/join', form, async (/** @type {any} */ req, /** @type {any} */ res) => {
    const ctx = ctxOf(req);
    const off = invitesOff(ctx);
    if (off) return void res.status(404).send(off);
    const acct = await resolveAccount(req, res);
    if (!acct) return void res.redirect(303, `${base}/account`);
    if (refusedAsCrossSite(req, origin)) return void res.status(403).send(errorPage(ctx));
    if (!csrfOk(acct.sid, req.body?.csrf)) return void res.status(403).send(errorPage(ctx));
    const token = offeredToken(req);
    clearAccountCookie(config, res, COOKIE_INVITE_ACCEPT);
    if (!token || acct.user.pending_approval) return void res.redirect(303, `${base}/account`);
    const result = await joinExisting({ pool, config }, acct.user.id, token, {
      ip: req.ip ?? null,
    });
    if (!result.ok) return void res.status(404).send(inviteInvalidPage(ctx));
    res.send(
      joinDonePage(ctx, { basePath: base, state: result.already ? 'already' : result.state }),
    );
  });

  router.post(
    '/account/join/decline',
    form,
    async (/** @type {any} */ req, /** @type {any} */ res) => {
      const ctx = ctxOf(req);
      const acct = await resolveAccount(req, res);
      if (!acct) return void res.redirect(303, `${base}/account`);
      if (refusedAsCrossSite(req, origin)) return void res.status(403).send(errorPage(ctx));
      if (!csrfOk(acct.sid, req.body?.csrf)) return void res.status(403).send(errorPage(ctx));
      clearAccountCookie(config, res, COOKIE_INVITE_ACCEPT);
      res.redirect(303, `${base}/account`);
    },
  );

  // The welcome page of a new account. A person waiting for approval may open only this page and
  // the account page (see the guard in account.js).
  router.get('/account/welcome', async (/** @type {any} */ req, /** @type {any} */ res) => {
    const acct = await resolveAccount(req, res);
    if (!acct || !acct.user.joined_by_invite) return void res.redirect(303, `${base}/account`);
    const { rows } = await pool.query(
      'SELECT inviter.display_name FROM users me LEFT JOIN users inviter ON inviter.id = me.invited_by WHERE me.id = $1',
      [acct.user.id],
    );
    res.send(
      welcomePage(ctxOf(req), {
        basePath: base,
        pending: Boolean(acct.user.pending_approval),
        inviter: rows[0]?.display_name ?? null,
        canAddEmail: mayAddUserEmail(acct.user, false),
        secondPasskey: await needsSecondPasskey(pool, config, acct.user),
      }),
    );
  });
}
