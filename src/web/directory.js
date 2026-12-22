/**
 * Staff directory: profile cards and group member lists for owner pickers, in apps where parish
 * workers sign in. Mounted at `/api/v1/directory`.
 *
 * Never public. Every request must authenticate as an OIDC client (Basic auth or X-Client-Id /
 * X-Client-Secret, as the discovery registration does) whose scope metadata lists `directory:read`.
 *
 * Visibility is group based. The client's `directory_groups` metadata lists the groups whose
 * members it may see (for example `parish/riihimaki/staff`). A user is visible only when they are a
 * member, directly or through an implying group, of one of those groups. Users outside them,
 * volunteers included, never show up, and a group outside the list is refused.
 */
import express from 'express';
import { parseClientCredentials, authenticateOidcClient } from '../services/clientAuth.js';
import { serviceScopesOf } from '../oidc/serviceScopes.js';
import { DIRECTORY_GROUP_RE } from '../clients/validate.js';

export const DIRECTORY_SCOPE = 'directory:read';
const MAX_MEMBERS = 500;
const DEFAULT_MEMBERS = 200;

/**
 * The groups a client may see, from its metadata. Empty when none are configured.
 * @param {Record<string, any> | undefined | null} metadata
 * @returns {string[]}
 */
export function directoryGroupsOf(metadata) {
  const list = metadata?.directory_groups;
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((g) => typeof g === 'string' && DIRECTORY_GROUP_RE.test(g)))];
}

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
 * CTEs: the group implication closure, the client's allowed groups, and the users visible to it
 * (members, directly or through an implying group, of an allowed group). Parameter $1 is the
 * array of allowed group names.
 */
const VISIBLE_CTE = `WITH RECURSIVE all_group_edges AS (
    SELECT source_group_id, implied_group_id FROM group_implications
    UNION
    SELECT age.source_group_id, gi.implied_group_id
      FROM all_group_edges age
      JOIN group_implications gi ON gi.source_group_id = age.implied_group_id
  ),
  allowed AS (SELECT id FROM groups WHERE name = ANY($1::text[])),
  visible AS (
    SELECT ug.user_id FROM user_groups ug WHERE ug.group_id IN (SELECT id FROM allowed)
    UNION
    SELECT ug.user_id FROM user_groups ug
      JOIN all_group_edges age ON age.source_group_id = ug.group_id
     WHERE age.implied_group_id IN (SELECT id FROM allowed)
  )`;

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
    const metadata = result.client.metadata;
    if (!serviceScopesOf(metadata).includes(DIRECTORY_SCOPE)) {
      return res
        .status(403)
        .json({ error: 'insufficient_scope', message: `Client lacks ${DIRECTORY_SCOPE}` });
    }
    const groups = directoryGroupsOf(metadata);
    if (groups.length === 0) {
      return res
        .status(403)
        .json({ error: 'forbidden', message: 'Client has no directory_groups' });
    }
    res.locals.directoryGroups = groups;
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
        `${VISIBLE_CTE}
           SELECT ${CARD_COLUMNS} FROM users u
            WHERE u.id = $2 AND u.status = 'active' AND u.account_type = 'person'
              AND u.id IN (SELECT user_id FROM visible)`,
        [res.locals.directoryGroups, sub],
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
        const allowedGroups = res.locals.directoryGroups;
        if (!allowedGroups.includes(name)) {
          return res.status(403).json({
            error: 'forbidden',
            message: "Group is not in this client's directory_groups",
          });
        }
        const limit = Math.min(
          Math.max(
            Number.parseInt(String(req.query.limit ?? DEFAULT_MEMBERS), 10) || DEFAULT_MEMBERS,
            1,
          ),
          MAX_MEMBERS,
        );
        // Members of the group directly or through an implying group, and visible to this client.
        const { rows } = await pool.query(
          `${VISIBLE_CTE},
           target_members AS (
             SELECT ug.user_id FROM user_groups ug
              WHERE ug.group_id = (SELECT id FROM groups WHERE name = $2)
             UNION
             SELECT ug.user_id FROM user_groups ug
               JOIN all_group_edges age ON age.source_group_id = ug.group_id
              WHERE age.implied_group_id = (SELECT id FROM groups WHERE name = $2)
           )
           SELECT ${CARD_COLUMNS} FROM users u
            WHERE u.status = 'active' AND u.account_type = 'person'
              AND u.id IN (SELECT user_id FROM visible)
              AND u.id IN (SELECT user_id FROM target_members)
            ORDER BY u.display_name
            LIMIT $3`,
          [allowedGroups, name, limit],
        );
        return res.json({ group: name, members: rows.map((r) => profileCard(issuer, r)) });
      } catch (err) {
        return next(err);
      }
    },
  );

  return router;
}
