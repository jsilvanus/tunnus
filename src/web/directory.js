/**
 * Staff directory: profile cards for a subject and group member lists, for owner pickers in apps
 * where parish workers sign in. Mounted at `/api/v1/directory`.
 *
 * Never public. Every request must authenticate as an OIDC client (Basic auth or X-Client-Id /
 * X-Client-Secret, as the discovery registration does) whose scope metadata lists `directory:read`.
 * Enabling the lookup for an app is therefore a per-client decision in the client's scope.
 */
import express from 'express';
import { parseClientCredentials, authenticateOidcClient } from '../services/clientAuth.js';
import { serviceScopesOf } from '../oidc/serviceScopes.js';

export const DIRECTORY_SCOPE = 'directory:read';
const MAX_MEMBERS = 500;
const DEFAULT_MEMBERS = 200;

/**
 * @param {string} issuer
 * @param {any} row
 */
export function profileCard(issuer, row) {
  const base = String(issuer).replace(/\/+$/, '');
  return {
    sub: row.id,
    name: row.display_name,
    title: row.title ?? null,
    picture:
      row.profile_photo_id && row.profile_photo_mime
        ? `${base}/profile-photo/${row.profile_photo_id}`
        : null,
    phone_number: row.phone_number ?? null,
    email: row.email,
  };
}

const CARD_COLUMNS = `u.id, u.email, u.display_name, u.title, u.phone_number,
  u.profile_photo_id, u.profile_photo_mime`;

/**
 * @param {{ pool: import('pg').Pool, keyEncryptionSecret?: string, issuer: string }} deps
 */
export function createDirectoryRouter({ pool, keyEncryptionSecret, issuer }) {
  const router = express.Router();

  /** @type {import('express').RequestHandler} */
  const requireDirectoryClient = async (req, res, next) => {
    if (!keyEncryptionSecret) {
      return res
        .status(500)
        .json({ error: 'server_error', message: 'Client authentication not configured' });
    }
    const creds = parseClientCredentials(req);
    if (!creds) {
      res.set('WWW-Authenticate', 'Basic realm="Directory"');
      return res
        .status(401)
        .json({ error: 'invalid_client', message: 'Client credentials required' });
    }
    const result = await authenticateOidcClient(
      pool,
      keyEncryptionSecret,
      creds.clientId,
      creds.clientSecret,
    );
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error, message: result.message });
    }
    if (!serviceScopesOf(result.client.metadata).includes(DIRECTORY_SCOPE)) {
      return res
        .status(403)
        .json({ error: 'insufficient_scope', message: `Client lacks ${DIRECTORY_SCOPE}` });
    }
    res.set('Cache-Control', 'no-store');
    next();
  };

  router.get('/api/v1/directory/profiles/:sub', requireDirectoryClient, async (req, res, next) => {
    try {
      const sub = String(req.params.sub);
      if (!/^[0-9a-f-]{36}$/i.test(sub)) {
        return res.status(400).json({ error: 'invalid_request', message: 'sub must be a UUID' });
      }
      const { rows } = await pool.query(
        `SELECT ${CARD_COLUMNS} FROM users u WHERE u.id = $1 AND u.status = 'active'`,
        [sub],
      );
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      return res.json(profileCard(issuer, rows[0]));
    } catch (err) {
      return next(err);
    }
  });

  router.get(
    '/api/v1/directory/groups/:name/members',
    requireDirectoryClient,
    async (req, res, next) => {
      try {
        const name = String(req.params.name);
        const limit = Math.min(
          Math.max(
            Number.parseInt(String(req.query.limit ?? DEFAULT_MEMBERS), 10) || DEFAULT_MEMBERS,
            1,
          ),
          MAX_MEMBERS,
        );
        // Members of the group directly, or through a group that implies it (same edges as loadUser).
        const { rows } = await pool.query(
          `WITH RECURSIVE all_group_edges AS (
           SELECT source_group_id, implied_group_id FROM group_implications
           UNION
           SELECT age.source_group_id, gi.implied_group_id
             FROM all_group_edges age
             JOIN group_implications gi ON gi.source_group_id = age.implied_group_id
         ),
         target AS (SELECT id FROM groups WHERE name = $1)
         SELECT DISTINCT ${CARD_COLUMNS}
           FROM users u
           JOIN user_groups ug ON ug.user_id = u.id
           LEFT JOIN all_group_edges age ON age.source_group_id = ug.group_id
          WHERE u.status = 'active'
            AND (ug.group_id IN (SELECT id FROM target)
                 OR age.implied_group_id IN (SELECT id FROM target))
          ORDER BY u.display_name
          LIMIT $2`,
          [name, limit],
        );
        if (rows.length === 0) {
          const exists = await pool.query('SELECT 1 FROM groups WHERE name = $1', [name]);
          if (exists.rowCount === 0) return res.status(404).json({ error: 'not_found' });
        }
        return res.json({ group: name, members: rows.map((r) => profileCard(issuer, r)) });
      } catch (err) {
        return next(err);
      }
    },
  );

  return router;
}
