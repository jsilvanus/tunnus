import express from 'express';
import { sendError } from '../admin/errors.js';
import { loadJwks } from '../oidc/keys.js';
import { verifyMcpJwt } from '../mcp/oauth.js';
import { isAccountActive } from '../accounts.js';

/** Scope a service client needs (see src/oidc/serviceScopes.js). */
export const LOOKUP_SCOPE = 'subject:lookup';
/** Scope for reading display names. Separate from the lookup, which returns no personal data. */
export const NAME_SCOPE = 'subject:name';
/** Largest batch one request may ask about. */
export const MAX_LOOKUP_BATCH = 500;
/** Default requests per client per minute (SUBJECT_LOOKUP_RATE_PER_MINUTE overrides). */
export const DEFAULT_LOOKUP_RATE_PER_MINUTE = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Status of each subject. Only existence and the account status are returned: no names,
 * e-mail addresses or group memberships. Unknown ids are reported as `not_found`.
 * @param {import('pg').Pool} pool
 * @param {string[]} subjects
 * @returns {Promise<{ sub: string, status: string }[]>} in the order of `subjects`
 */
export async function lookupSubjects(pool, subjects) {
  const unique = [...new Set(subjects)];
  const { rows } = await pool.query(
    `SELECT u.id, u.status, u.account_type, o.status AS owner_status,
            o.activates_at AS owner_activates_at, o.disables_at AS owner_disables_at
       FROM users u
       LEFT JOIN users o ON o.id = u.owner_user_id
      WHERE u.id = ANY($1::uuid[])`,
    [unique],
  );
  const byId = new Map(
    rows.map((r) => {
      // An agent works only while its owner's account is active (see isAccountUsable).
      const ownerActive = isAccountActive({
        status: r.owner_status,
        activates_at: r.owner_activates_at,
        disables_at: r.owner_disables_at,
      });
      const disabledByOwner = r.account_type === 'agent' && r.status === 'active' && !ownerActive;
      return [String(r.id), disabledByOwner ? 'disabled' : String(r.status)];
    }),
  );
  return subjects.map((sub) => ({ sub, status: byId.get(sub) ?? 'not_found' }));
}

/**
 * Display name of each subject, for a service that shows who made something. Nothing else about
 * the person is returned. Unknown ids get `null`.
 * @param {import('pg').Pool} pool
 * @param {string[]} subjects
 * @returns {Promise<{ sub: string, name: string | null }[]>} in the order of `subjects`
 */
export async function nameSubjects(pool, subjects) {
  const { rows } = await pool.query(
    'SELECT id, display_name FROM users WHERE id = ANY($1::uuid[])',
    [[...new Set(subjects)]],
  );
  const byId = new Map(rows.map((r) => [String(r.id), String(r.display_name)]));
  return subjects.map((sub) => ({ sub, name: byId.get(sub.toLowerCase()) ?? null }));
}

/**
 * POST /api/v1/subjects/lookup and POST /api/v1/subjects/names. Body
 * `{ "subjects": ["<sub>", ...] }` (1 to 500 ids). Both require a Tunnus access token from a
 * client_credentials grant whose resource is `lookupResource`; the scope must include
 * `subject:lookup` or `subject:name` respectively. The token's client must still be enabled.
 * The two share one rate limit.
 *
 * @param {{
 *   pool: import('pg').Pool,
 *   issuer: string,
 *   lookupResource: string,
 *   keyEncryptionSecret: string,
 *   rateLimitPerMinute?: number,
 *   now?: () => number,
 * }} deps
 */
export function createSubjectLookupRouter({
  pool,
  issuer,
  lookupResource,
  keyEncryptionSecret,
  rateLimitPerMinute = DEFAULT_LOOKUP_RATE_PER_MINUTE,
  now = () => Date.now(),
}) {
  const router = express.Router();
  const jsonBody = express.json({ limit: '64kb' });
  /** Fixed one-minute window per client_id: { start, count }. In-process, so per instance. */
  /** @type {Map<string, { start: number, count: number }>} */
  const windows = new Map();

  /**
   * @param {string} clientId
   * @returns {number} seconds to wait, or 0 when the request is allowed
   */
  const takeRate = (clientId) => {
    const t = now();
    const w = windows.get(clientId);
    if (!w || t - w.start >= 60_000) {
      windows.set(clientId, { start: t, count: 1 });
      return 0;
    }
    if (w.count >= rateLimitPerMinute) return Math.ceil((w.start + 60_000 - t) / 1000);
    w.count++;
    return 0;
  };

  /** @type {{ keys: any[] } | undefined} */
  let cachedJwks;
  let fetchedAt = 0;
  /** @param {boolean} [force] */
  const getJwks = async (force = false) => {
    if (force || !cachedJwks || Date.now() - fetchedAt > 60_000) {
      cachedJwks = await loadJwks(pool, keyEncryptionSecret);
      fetchedAt = Date.now();
    }
    return cachedJwks;
  };

  /**
   * @param {string} scope the scope the token needs
   * @param {(pool: import('pg').Pool, subjects: string[]) => Promise<object[]>} answer
   * @returns {import('express').RequestHandler}
   */
  const batchHandler = (scope, answer) => async (req, res, next) => {
    try {
      const header = req.headers.authorization ?? '';
      const match = /^Bearer\s+(\S+)$/i.exec(header);
      if (!match) {
        res.set('WWW-Authenticate', 'Bearer');
        return void sendError(res, 401, 'unauthorized', 'Bearer token required');
      }

      const verified = await verifyMcpJwt({
        token: match[1],
        issuer,
        audience: lookupResource,
        getJwks,
        requiredScope: scope,
      });
      if (!verified.ok) {
        if (verified.reason === 'missing_scope') {
          res.set('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${scope}"`);
          return void sendError(res, 403, 'forbidden', `Token lacks ${scope}`);
        }
        res.set('WWW-Authenticate', 'Bearer error="invalid_token"');
        return void sendError(res, 401, 'unauthorized', 'Invalid or expired token');
      }

      const clientId = String(verified.claims.client_id ?? '');
      const { rows: clientRows } = await pool.query(
        'SELECT disabled FROM oidc_clients WHERE client_id = $1',
        [clientId],
      );
      if (!clientRows[0] || clientRows[0].disabled) {
        res.set('WWW-Authenticate', 'Bearer error="invalid_token"');
        return void sendError(res, 401, 'unauthorized', 'Client is unknown or disabled');
      }

      const retryAfter = takeRate(clientId);
      if (retryAfter > 0) {
        res.set('Retry-After', String(retryAfter));
        return void sendError(res, 429, 'rate_limited', 'Too many lookups; try again later');
      }

      const subjects = req.body?.subjects;
      if (
        !Array.isArray(subjects) ||
        subjects.length === 0 ||
        subjects.length > MAX_LOOKUP_BATCH ||
        !subjects.every((s) => typeof s === 'string' && UUID.test(s))
      ) {
        return void sendError(
          res,
          400,
          'invalid_request',
          `subjects must be 1 to ${MAX_LOOKUP_BATCH} user ids (UUIDs)`,
        );
      }

      const results = await answer(pool, subjects);
      res.set('Cache-Control', 'no-store');
      res.json({ results });
    } catch (err) {
      next(err);
    }
  };

  router.post('/api/v1/subjects/lookup', jsonBody, batchHandler(LOOKUP_SCOPE, lookupSubjects));
  router.post('/api/v1/subjects/names', jsonBody, batchHandler(NAME_SCOPE, nameSubjects));

  return router;
}
