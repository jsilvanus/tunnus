import { deleteUserAccount, GROUP_CLOSURE_SQL } from '../accounts.js';
import { sendDeletionLogouts } from '../agents.js';
import { audit } from '../audit.js';
import { mayDeleteOwnAccount } from '../inviteRules.js';
import { errorFields, logger } from '../logger.js';
import { t } from '../i18n.js';
import { errorPage, esc, layout } from './pages.js';
import { invitationVerifyBlock, STYLE } from './invitePages.js';
import { refusedAsCrossSite } from './security.js';

/**
 * Deleting your own account (docs/invitations-plan.md, phase 5): /account/delete. Offered to people
 * who joined by invitation, not to administrators, and also to people still waiting for approval,
 * who may withdraw. The POST order is the same as on every account form: session, same origin,
 * CSRF, then the rights. A fresh proof is needed, so a stolen session cannot delete an account.
 */

/**
 * @typedef {{
 *   config: import('../config.js').Config,
 *   pool: import('pg').Pool,
 *   form: import('express').RequestHandler,
 *   resolveAccount: (req: any, res: any) => Promise<any>,
 *   ctxOf: (req: any) => { config: any, locale: any },
 *   csrfOk: (sid: string, sent: unknown) => boolean,
 *   hasFreshProof: (req: any, acct: any) => boolean,
 *   getProvider?: () => any,
 *   clearSignInCookies: (res: any) => void,
 * }} DeleteRouteDeps
 */

/**
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function inTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * How many agent accounts the person owns. Those go with the person, so the pages say so.
 * @param {import('pg').Pool} pool
 * @param {string} userId
 */
async function agentCount(pool, userId) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM users WHERE owner_user_id = $1 AND account_type = 'agent'`,
    [userId],
  );
  return rows[0].n;
}

/**
 * The deletion page: what is removed, that applications are told, that it cannot be undone, the
 * agents that go too, and a ticked box. Without a fresh proof it shows the confirmation block
 * instead, which returns here.
 * @param {{ config: any, locale: any }} ctx
 * A pending person (not yet approved) may not open the passkey pages, so without a fresh proof they
 * sign out and sign in again instead of being sent to them.
 * @param {{ basePath: string, csrf: string, fresh: boolean, hasEmail: boolean, passkeysOn: boolean, pending?: boolean, agents: number, notice?: string }} p
 */
export function deleteOwnPage(ctx, p) {
  const { locale } = ctx;
  const base = esc(p.basePath);
  const brand = ctx.config.brand.name;
  const body = p.fresh
    ? `<p>${esc(t(locale, 'delete_intro', { brand }))}</p>
<h3>${esc(t(locale, 'delete_what_title'))}</h3>
<p>${esc(t(locale, 'delete_what_body'))}</p>
<p>${esc(t(locale, 'delete_apps', { brand }))}</p>
${p.agents > 0 ? `<p>${esc(t(locale, 'delete_agents', { count: String(p.agents) }))}</p>` : ''}
${p.notice ? `<p class="inv-error">${esc(t(locale, p.notice))}</p>` : ''}
<form method="post" action="${base}/account/delete">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<label class="inv-check"><input type="checkbox" name="confirm" value="yes"><span>${esc(t(locale, 'delete_confirm'))}</span></label>
<p><button class="danger">${esc(t(locale, 'delete_button'))}</button></p>
</form>`
    : p.pending && !p.hasEmail
      ? `<p>${esc(t(locale, 'delete_verify_pending'))}</p>
<form method="post" action="${base}/account/logout">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<button class="secondary">${esc(t(locale, 'logout_title'))}</button></form>`
      : `<p>${esc(t(locale, 'delete_verify_first'))}</p>
${invitationVerifyBlock(ctx, {
  basePath: p.basePath,
  csrf: p.csrf,
  hasEmail: p.hasEmail,
  passkeysOn: p.passkeysOn,
  intro: 'delete_verify_first',
  next: 'delete',
})}`;
  return layout(
    ctx,
    t(locale, 'delete_title'),
    `${STYLE()}
<h2>${esc(t(locale, 'delete_title'))}</h2>
${body}
<p><a href="${base}/account">${esc(t(locale, 'passkeys_back'))}</a></p>`,
  );
}

/**
 * The page after a deletion. Plain: the person is signed out already.
 * @param {{ config: any, locale: any }} ctx
 * @param {{ agents: number }} p
 */
export function deletedOwnPage(ctx, p) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'delete_done_title'),
    `${STYLE()}
<h2>${esc(t(locale, 'delete_done_title'))}</h2>
<p>${esc(t(locale, 'delete_done_body'))}</p>
${p.agents > 0 ? `<p>${esc(t(locale, 'delete_done_agents'))}</p>` : ''}`,
  );
}

/**
 * Routes for /account/delete. Registered on the account router after the agent guard, so an agent's
 * session never reaches them, and after the pending guard has let the path through.
 * @param {any} router
 * @param {DeleteRouteDeps} deps
 */
export function registerDeleteOwnRoutes(router, deps) {
  const { config, pool, form, resolveAccount, ctxOf, csrfOk, hasFreshProof, getProvider } = deps;
  const base = config.basePath;
  const origin = new URL(config.issuer).origin;
  const passkeysOn = config.passkeys?.enabled === true;

  /**
   * The signed-in person, when they may delete their own account. Otherwise the redirect to the
   * account page, and null.
   * @param {any} req
   * @param {any} res
   */
  async function eligibleAccount(req, res) {
    const acct = await resolveAccount(req, res);
    if (!acct || !mayDeleteOwnAccount(acct.user)) {
      res.redirect(303, `${base}/account`);
      return null;
    }
    return acct;
  }

  router.get('/account/delete', async (/** @type {any} */ req, /** @type {any} */ res) => {
    const acct = await eligibleAccount(req, res);
    if (!acct) return;
    const notice = req.query.error === 'delete_err_confirm' ? 'delete_err_confirm' : undefined;
    res.send(
      deleteOwnPage(ctxOf(req), {
        basePath: base,
        csrf: acct.csrf,
        fresh: hasFreshProof(req, acct),
        hasEmail: acct.user.email !== null,
        passkeysOn,
        pending: Boolean(acct.user.pending_approval),
        agents: await agentCount(pool, acct.user.id),
        notice,
      }),
    );
  });

  router.post('/account/delete', form, async (/** @type {any} */ req, /** @type {any} */ res) => {
    const acct = await eligibleAccount(req, res);
    if (!acct) return;
    const ctx = ctxOf(req);
    if (refusedAsCrossSite(req, origin)) {
      return void res.status(403).send(errorPage(ctx));
    }
    if (!csrfOk(acct.sid, req.body?.csrf)) {
      return void res.status(403).send(errorPage(ctx));
    }
    const userId = String(acct.user.id);
    if (!hasFreshProof(req, acct)) {
      return void res.send(
        deleteOwnPage(ctx, {
          basePath: base,
          csrf: acct.csrf,
          fresh: false,
          hasEmail: acct.user.email !== null,
          passkeysOn,
          pending: Boolean(acct.user.pending_approval),
          agents: 0,
        }),
      );
    }
    if (req.body?.confirm !== 'yes') {
      return void res.redirect(303, `${base}/account/delete?error=delete_err_confirm`);
    }

    const agents = await agentCount(pool, userId);
    // Logouts go out before the rows go, as the inactivity cleanup does. Nothing is revoked here:
    // the deletion revokes in its own transaction, so a refused deletion ends no sessions.
    try {
      await sendDeletionLogouts({ pool, config, getProvider }, userId, 'account_deleted');
    } catch (err) {
      logger.warn({ err: errorFields(err), userId }, 'deletion logouts failed');
    }
    const removed = await inTransaction(pool, async (client) => {
      // The rule is checked again under the lock: a change of groups since the page was shown
      // must not let an administrator's account go this way.
      const { rows: locked } = await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [
        userId,
      ]);
      if (!locked[0] || !mayDeleteOwnAccount(await loadRights(client, userId))) return false;
      const n = await deleteUserAccount(client, userId, { reason: 'admin' });
      if (n === 1) {
        await audit(client, {
          actorUserId: null,
          action: 'user.deleted_self',
          targetType: 'user',
          targetId: userId,
          ip: req.ip ?? null,
          details: { agents },
        });
      }
      return n === 1;
    });
    if (!removed) return void res.redirect(303, `${base}/account`);

    deps.clearSignInCookies(res);
    const oidcPath = base || '/';
    const secure = config.issuer.startsWith('https:');
    res.clearCookie('_session', { httpOnly: true, sameSite: 'lax', secure, path: oidcPath });
    res.clearCookie('_session.sig', { httpOnly: true, sameSite: 'lax', secure, path: oidcPath });
    res.send(deletedOwnPage(ctx, { agents }));
  });
}

/**
 * The rights of an account as the rule sees them, read under the lock.
 * @param {import('pg').PoolClient} client
 * @param {string} userId
 */
async function loadRights(client, userId) {
  const { rows } = await client.query(
    `${GROUP_CLOSURE_SQL}
     SELECT u.joined_by_invite, u.account_type, u.is_admin,
            coalesce(array_agg(g.name) FILTER (WHERE g.name IS NOT NULL), '{}') AS groups
       FROM users u
       LEFT JOIN user_effective_groups ueg ON ueg.user_id = u.id
       LEFT JOIN groups g ON g.id = ueg.group_id
      WHERE u.id = $1
      GROUP BY u.id`,
    [userId],
  );
  const row = rows[0];
  return row ? { ...row, groups: row.groups ?? [] } : {};
}
