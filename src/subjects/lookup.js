import express from 'express';
import { sendError } from '../admin/errors.js';
import { loadJwks } from '../oidc/keys.js';
import { verifyMcpJwt } from '../mcp/oauth.js';

/** Scope a service client needs (see src/oidc/serviceScopes.js). */
export const LOOKUP_SCOPE = 'subject:lookup';
/** Largest batch one request may ask about. */
export const MAX_LOOKUP_BATCH = 500;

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
  const { rows } = await pool.query('SELECT id, status FROM users WHERE id = ANY($1::uuid[])', [
    unique,
  ]);
  const byId = new Map(rows.map((r) => [String(r.id), String(r.status)]));
  return subjects.map((sub) => ({ sub, status: byId.get(sub) ?? 'not_found' }));
}

/**
 * POST /api/v1/subjects/lookup. Body `{ "subjects": ["<sub>", ...] }` (1 to 500 ids).
 * Requires a Tunnus access token from a client_credentials grant whose resource is
 * `lookupResource` and whose scope includes `subject:lookup`. The token's client must still be
 * enabled.
 *
 * @param {{
 *   pool: import('pg').Pool,
 *   issuer: string,
 *   lookupResource: string,
 *   keyEncryptionSecret: string,
 *   now?: () => number,
 * }} deps
 */
export function createSubjectLookupRouter({ pool, issuer, lookupResource, keyEncryptionSecret }) {
  const router = express.Router();
  const jsonBody = express.json({ limit: '64kb' });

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

  router.post('/api/v1/subjects/lookup', jsonBody, async (req, res, next) => {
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
        requiredScope: LOOKUP_SCOPE,
      });
      if (!verified.ok) {
        if (verified.reason === 'missing_scope') {
          res.set('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${LOOKUP_SCOPE}"`);
          return void sendError(res, 403, 'forbidden', 'Token lacks subject:lookup');
        }
        res.set('WWW-Authenticate', 'Bearer error="invalid_token"');
        return void sendError(res, 401, 'unauthorized', 'Invalid or expired token');
      }

      const { rows: clientRows } = await pool.query(
        'SELECT disabled FROM oidc_clients WHERE client_id = $1',
        [String(verified.claims.client_id ?? '')],
      );
      if (!clientRows[0] || clientRows[0].disabled) {
        res.set('WWW-Authenticate', 'Bearer error="invalid_token"');
        return void sendError(res, 401, 'unauthorized', 'Client is unknown or disabled');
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

      const results = await lookupSubjects(pool, subjects);
      res.set('Cache-Control', 'no-store');
      res.json({ results });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
