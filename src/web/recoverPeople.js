import { InviteError } from '../invitations.js';
import { createRecoveryLink, listRecoverablePeople, reactivateAccount } from '../recovery.js';
import { qrDataUrl } from '../qr.js';
import { invitationNotFoundPage, invitationVerifyPage } from './invitePages.js';
import { peoplePage, recoveryLinkPage } from './recoverPages.js';

/**
 * The leader's pages for people who lost their passkey or were disabled for inactivity
 * (docs/invitations-plan.md, phase 4): /account/invitations/people, a new sign-in link, and
 * reactivation. Registered by src/web/invitations.js before its /account/invitations/:id route, so
 * "people" is never read as an invitation id. Each POST checks the session, the origin and the
 * CSRF token, then a fresh proof, then the rule in src/recovery.js.
 */

/** Notice and error keys a redirect may carry. */
const NOTICE_KEYS = new Set(['people_notice_reactivated']);
const ERROR_KEYS = new Set(['people_err_forbidden']);

/**
 * @typedef {{
 *   config: import('../config.js').Config,
 *   pool: import('pg').Pool,
 *   form: import('express').RequestHandler,
 *   ctxOf: (req: any) => { config: any, locale: any },
 *   leaderOf: (req: any, res: any) => Promise<any>,
 *   leaderPost: (req: any, res: any) => Promise<any>,
 *   hasFreshProof: (req: any, acct: any) => boolean,
 * }} PeopleRouteDeps
 */

/**
 * @param {any} router
 * @param {PeopleRouteDeps} deps
 */
export function registerPeopleRoutes(router, deps) {
  const { config, pool, form, ctxOf, leaderOf, leaderPost, hasFreshProof } = deps;
  const base = config.basePath;
  const peopleUrl = `${base}/account/invitations/people`;
  const store = { pool, config };

  /**
   * The people, with the notice and the error the redirect carried (translated on the page).
   * @param {any} req
   * @param {any} res
   */
  router.get(
    '/account/invitations/people',
    async (/** @type {any} */ req, /** @type {any} */ res) => {
      const acct = await leaderOf(req, res);
      if (!acct) return;
      const notice =
        typeof req.query.notice === 'string' && NOTICE_KEYS.has(req.query.notice)
          ? req.query.notice
          : undefined;
      const error =
        typeof req.query.error === 'string' && ERROR_KEYS.has(req.query.error)
          ? req.query.error
          : undefined;
      res.send(
        peoplePage(ctxOf(req), {
          basePath: base,
          csrf: acct.csrf,
          people: await listRecoverablePeople(store, acct.user.id),
          notice,
          error,
        }),
      );
    },
  );

  /**
   * The same gate as for making an invitation: a fresh proof, or the verify page. Null after the
   * answer when the request must stop here.
   * @param {any} req
   * @param {any} res
   * @param {any} acct
   */
  const gateFresh = (req, res, acct) => {
    if (hasFreshProof(req, acct) || acct.freshEmail) return true;
    res.send(
      invitationVerifyPage(ctxOf(req), {
        basePath: base,
        csrf: acct.csrf,
        hasEmail: acct.user.email !== null,
        passkeysOn: config.passkeys?.enabled === true,
        intro: 'people_verify',
      }),
    );
    return false;
  };

  /**
   * Map a refusal of the rule: a missing person is the not-found page, any other refusal goes back
   * to the list with a key.
   * @param {any} err
   * @param {any} req
   * @param {any} res
   */
  const refused = (err, req, res) => {
    if (!(err instanceof InviteError)) throw err;
    if (err.status === 404)
      return void res.status(404).send(invitationNotFoundPage(ctxOf(req), base));
    return void res.redirect(303, `${peopleUrl}?error=people_err_forbidden`);
  };

  router.post(
    '/account/invitations/people/:userId/recovery',
    form,
    async (/** @type {any} */ req, /** @type {any} */ res) => {
      const acct = await leaderPost(req, res);
      if (!acct) return;
      if (!gateFresh(req, res, acct)) return;
      const userId = String(req.params.userId);
      try {
        const made = await createRecoveryLink(store, acct.user.id, userId, { ip: req.ip ?? null });
        const link = `${config.issuer}/recover/${made.token}`;
        const { rows } = await pool.query('SELECT display_name FROM users WHERE id = $1', [userId]);
        res.send(
          recoveryLinkPage(ctxOf(req), {
            basePath: base,
            link,
            qr: qrDataUrl(link),
            name: rows[0]?.display_name ?? null,
            expiresAt: made.expiresAt,
          }),
        );
      } catch (err) {
        refused(err, req, res);
      }
    },
  );

  router.post(
    '/account/invitations/people/:userId/reactivate',
    form,
    async (/** @type {any} */ req, /** @type {any} */ res) => {
      const acct = await leaderPost(req, res);
      if (!acct) return;
      if (!gateFresh(req, res, acct)) return;
      try {
        await reactivateAccount(store, acct.user.id, String(req.params.userId), {
          ip: req.ip ?? null,
        });
        res.redirect(303, `${peopleUrl}?notice=people_notice_reactivated`);
      } catch (err) {
        refused(err, req, res);
      }
    },
  );
}
