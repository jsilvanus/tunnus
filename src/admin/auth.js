import { audit } from '../audit.js';
import { errorFields, logger } from '../logger.js';

import { findActiveToken, TOKEN_PATTERN } from '../adminTokens.js';
import { sendError } from './errors.js';

/**
 * The admin check, read fresh from the database: the user exists, is active and has `is_admin`.
 * The admin API applies it to OAuth bearer tokens; the hosted MCP endpoint and the web commit route
 * use the same check, so no path grants admin rights that the admin API itself would refuse.
 * @param {import('pg').Pool} pool
 * @param {unknown} userId
 * @returns {Promise<{ ok: true, user: { id: string, email: string | null, display_name: string | null, status: string, is_admin: boolean } } | { ok: false, reason: 'unknown' | 'disabled' | 'not_admin' }>}
 */
export async function activeAdminById(pool, userId) {
  if (typeof userId !== 'string' || !userId) return { ok: false, reason: 'unknown' };
  const { rows } = await pool.query(
    'SELECT id, email, display_name, status, is_admin FROM users WHERE id = $1',
    [userId],
  );
  const user = rows[0];
  if (!user) return { ok: false, reason: 'unknown' };
  if (user.status !== 'active') return { ok: false, reason: 'disabled' };
  if (!user.is_admin) return { ok: false, reason: 'not_admin' };
  return { ok: true, user };
}

/**
 * Bearer-token middleware for the admin API. Sets `req.admin` on success.
 * Failures are audited as `admin.auth_failed` with a reason. An IP with more than `failureLimit`
 * failures in `windowMs` gets 429 (not audited) for requests without a valid token; a valid token
 * is always accepted.
 * @param {{
 *   pool: import('pg').Pool,
 *   failureLimit?: number,
 *   windowMs?: number,
 *   verifyOAuthToken?: (token: string) => Promise<{ ok: true, sub: string, claims?: Record<string, any> } | { ok: false, reason: string }>,
 * }} deps
 * @returns {import('express').RequestHandler}
 */
export function createAdminAuth({
  pool,
  failureLimit = 20,
  windowMs = 10 * 60 * 1000,
  verifyOAuthToken,
}) {
  /** @type {Map<string, number[]>} */
  const failures = new Map();

  /**
   * Failure timestamps for a key within the window.
   * @param {string} key
   * @param {number} now
   */
  function recent(key, now) {
    const kept = (failures.get(key) ?? []).filter((t) => now - t < windowMs);
    if (kept.length) failures.set(key, kept);
    else failures.delete(key);
    return kept;
  }

  return async function adminAuth(req, res, next) {
    if (/** @type {any} */ (req).admin) return void next();
    const ip = req.ip ?? null;
    const key = ip ?? 'unknown';
    try {
      // The token is checked first: a valid token is accepted even from an IP over the limit.
      // The limit only refuses requests whose token is missing or invalid.
      /** @param {string} reason */
      const fail = async (reason) => {
        if (recent(key, Date.now()).length > failureLimit) {
          return void sendError(
            res,
            429,
            'rate_limited',
            'Too many failed attempts; try again later',
          );
        }
        failures.set(key, [...recent(key, Date.now()), Date.now()]);
        await audit(pool, { action: 'admin.auth_failed', ip, details: { reason } });
        res.set('WWW-Authenticate', 'Bearer');
        sendError(res, 401, 'unauthorized', 'Missing or invalid admin token');
      };

      const header = req.headers.authorization;
      if (header === undefined) return void (await fail('missing'));
      const match = /^Bearer\s+(\S+)$/i.exec(header);
      const value = match?.[1];
      if (!value) return void (await fail('malformed'));

      if (TOKEN_PATTERN.test(value)) {
        const found = await findActiveToken(pool, value);
        if (!found.ok) return void (await fail(found.reason));

        await pool.query(
          `UPDATE admin_tokens SET last_used_at = now()
            WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
          [found.token.id],
        );
        /** @type {any} */ (req).admin = {
          userId: found.user.id,
          tokenId: found.token.id,
          token: found.token,
          user: found.user,
        };
        return void next();
      }

      if (!verifyOAuthToken || !value.includes('.')) return void (await fail('malformed'));

      const verified = await verifyOAuthToken(value);
      if (!verified.ok) return void (await fail(verified.reason));

      const admin = await activeAdminById(pool, verified.sub);
      if (!admin.ok) return void (await fail(admin.reason));
      const user = admin.user;

      /** @type {any} */ (req).admin = {
        userId: user.id,
        tokenId: null,
        token: null,
        clientId: verified.claims?.client_id ?? null,
        user,
      };
      next();
    } catch (err) {
      logger.error({ err: errorFields(err) }, 'admin auth failed unexpectedly');
      sendError(res, 500, 'internal', 'Internal error');
    }
  };
}
