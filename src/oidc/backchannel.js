import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { getActiveKey } from './keys.js';
import { revokeUserSessions } from '../accounts.js';
import { audit } from '../audit.js';
import { errorFields, logger } from '../logger.js';
import { forEachLimit } from '../concurrency.js';

/** Logouts in flight at once, across the clients of one account. */
export const BACKCHANNEL_CONCURRENCY = 5;

/**
 * Build and sign an RS256 logout_token JWT.
 * @param {{
 *   config: import('../config.js').Config,
 *   activeKey: Record<string, any>,
 *   userId: string,
 *   clientId: string,
 *   sid?: string,
 *   events?: Record<string, any>,
 * }} params
 * @returns {string}
 */
export function createLogoutToken({ config, activeKey, userId, clientId, sid, events }) {
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    kid: activeKey.kid,
  };
  const payload = {
    iss: config.issuer,
    sub: userId,
    aud: clientId,
    iat: Math.floor(Date.now() / 1000),
    jti: randomUUID(),
    ...(sid ? { sid } : {}),
    events: events || {
      'http://schemas.openid.net/event/backchannel-logout': {},
      'https://tunnus.fi/event/mcp-revoke': {},
    },
  };

  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const privateKey = createPrivateKey({ key: activeKey, format: 'jwk' });
  const signature = sign('sha256', Buffer.from(signingInput), privateKey).toString('base64url');

  return `${signingInput}.${signature}`;
}

/**
 * Look up an active OIDC session's `sid` for a user + client pair.
 * @param {import('pg').Pool | undefined} pool
 * @param {string} userId
 * @param {string} clientId
 * @returns {Promise<string | undefined>}
 */
async function findSessionSid(pool, userId, clientId) {
  if (!pool) return undefined;
  try {
    const { rows } = await pool.query(
      `SELECT payload->'authorizations'->$2->>'sid' AS sid, payload->>'uid' AS uid
         FROM oidc_payloads
        WHERE type = 'Session'
          AND payload->>'accountId' = $1
          AND (expires_at IS NULL OR expires_at > now())
        ORDER BY expires_at DESC NULLS LAST
        LIMIT 1`,
      [userId, clientId],
    );
    const row = rows[0];
    return row?.sid || row?.uid || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Dispatch back-channel logout to a registered client.
 * @param {{
 *   config: import('../config.js').Config,
 *   pool: import('pg').Pool,
 *   getProvider: () => any | any,
 *   userId: string,
 *   clientId: string,
 *   sid?: string,
 *   events?: Record<string, any>,
 * }} params
 * @returns {Promise<{ dispatched: boolean, status?: number, error?: string }>}
 */
export async function dispatchBackchannelLogout({
  config,
  pool,
  getProvider,
  userId,
  clientId,
  sid,
  events,
}) {
  try {
    const provider = typeof getProvider === 'function' ? await getProvider() : getProvider;
    if (!provider?.Client) {
      return { dispatched: false, error: 'no_provider' };
    }
    const client = await provider.Client.find(clientId);
    if (!client) {
      return { dispatched: false, error: 'client_not_found' };
    }

    const logoutUri = client.backchannel_logout_uri || client.backchannelLogoutUri;
    if (!logoutUri) {
      return { dispatched: false, error: 'no_backchannel_logout_uri' };
    }

    const resolvedSid = sid || (await findSessionSid(pool, userId, clientId));
    const activeKey = await getActiveKey(pool, config.keyEncryptionSecret);
    const logoutToken = createLogoutToken({
      config,
      activeKey,
      userId,
      clientId,
      sid: resolvedSid,
      events,
    });

    const body = new URLSearchParams();
    body.set('logout_token', logoutToken);

    const response = await fetch(logoutUri, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      logger.warn(
        { clientId, uri: logoutUri, status: response.status },
        'backchannel logout response not ok',
      );
      if (pool) {
        await audit(pool, {
          actorUserId: userId,
          action: 'backchannel_logout.failed',
          targetType: 'client',
          targetId: clientId,
          details: { status: response.status, uri: logoutUri },
        }).catch(() => undefined);
      }
      return { dispatched: false, status: response.status, error: `status_${response.status}` };
    }

    logger.info({ clientId, uri: logoutUri }, 'backchannel logout delivered');
    if (pool) {
      await audit(pool, {
        actorUserId: userId,
        action: 'backchannel_logout.dispatched',
        targetType: 'client',
        targetId: clientId,
        details: { uri: logoutUri },
      }).catch(() => undefined);
    }
    return { dispatched: true, status: response.status };
  } catch (err) {
    logger.warn({ err: errorFields(err), clientId }, 'backchannel logout dispatch failed');
    if (pool) {
      await audit(pool, {
        actorUserId: userId,
        action: 'backchannel_logout.failed',
        targetType: 'client',
        targetId: clientId,
        details: { error: /** @type {any} */ (err)?.name || 'Error' },
      }).catch(() => undefined);
    }
    return { dispatched: false, error: /** @type {any} */ (err)?.name || 'Error' };
  }
}

/**
 * The distinct clients that hold a live session, grant or token of an account. Read before the
 * sessions are revoked, so the logouts can still name them.
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {string} userId
 * @returns {Promise<string[]>}
 */
export async function sessionClientIds(db, userId) {
  const { rows } = await db.query(
    `SELECT DISTINCT payload->>'clientId' AS client_id
       FROM oidc_payloads
      WHERE payload->>'accountId' = $1 AND (expires_at IS NULL OR expires_at > now())`,
    [userId],
  );
  return rows.map((r) => r.client_id).filter(Boolean);
}

/**
 * Dispatch backchannel logout and MCP revocation to ALL clients where the user has active grants,
 * sessions, or tokens, then revoke all sessions and admin tokens. With `revoke: false` the
 * logouts are sent and nothing is revoked (used before a deletion, which revokes in its own
 * transaction, so that a failed deletion does not end anyone's sessions).
 * @param {{
 *   config: import('../config.js').Config,
 *   pool: import('pg').Pool,
 *   getProvider?: () => any | any,
 *   userId: string,
 *   events?: Record<string, any>,
 *   reason?: string,
 *   revoke?: boolean,
 *   clientIds?: string[],
 * }} params
 * @returns {Promise<{ clientIds: string[], count: number }>}
 */
export async function dispatchAllBackchannelLogouts({
  config,
  pool,
  getProvider,
  userId,
  events,
  reason = 'account_disabled',
  revoke = true,
  clientIds: knownClientIds,
}) {
  // The caller may pass the clients it read before it revoked the sessions (src/recovery.js).
  const clientIds = knownClientIds ?? (await sessionClientIds(pool, userId));

  if (getProvider) {
    // In parallel, at most BACKCHANNEL_CONCURRENCY at a time: one slow client (up to its 5 s timeout)
    // does not hold up the others. Each dispatch catches its own errors, so one failure stays alone.
    await forEachLimit(clientIds, BACKCHANNEL_CONCURRENCY, async (clientId) => {
      try {
        await dispatchBackchannelLogout({
          config,
          pool,
          getProvider,
          userId,
          clientId,
          events: events || {
            'http://schemas.openid.net/event/backchannel-logout': {},
            'https://tunnus.fi/event/mcp-revoke': { reason },
          },
        });
      } catch (err) {
        logger.warn(
          { err: errorFields(err), clientId, userId },
          'failed to dispatch backchannel logout in broadcast',
        );
      }
    });
  }

  if (!revoke) return { clientIds, count: 0 };
  const revokedCount = await revokeUserSessions(pool, userId);
  await pool.query(
    'UPDATE admin_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
    [userId],
  );

  return { clientIds, count: revokedCount };
}

/**
 * Dispatch back-channel logout to all clients authorized in a user's OIDC session on sign-out.
 * @param {{
 *   config: import('../config.js').Config,
 *   pool: import('pg').Pool,
 *   getProvider?: () => any | any,
 *   userId: string,
 *   authorizations?: Record<string, { sid?: string }>,
 * }} params
 * @returns {Promise<string[]>}
 */
export async function dispatchSessionBackchannelLogouts({
  config,
  pool,
  getProvider,
  userId,
  authorizations,
}) {
  if (!getProvider || !userId) return [];
  /** @type {Map<string, string | undefined>} */
  const targets = new Map();
  if (authorizations && typeof authorizations === 'object') {
    for (const [clientId, auth] of Object.entries(authorizations)) {
      if (clientId) targets.set(clientId, auth?.sid);
    }
  }
  if (targets.size === 0 && pool) {
    try {
      const { rows } = await pool.query(
        `SELECT payload->'authorizations' AS authorizations
           FROM oidc_payloads
          WHERE type = 'Session'
            AND payload->>'accountId' = $1
            AND (expires_at IS NULL OR expires_at > now())`,
        [userId],
      );
      for (const row of rows) {
        const auths = row.authorizations;
        if (auths && typeof auths === 'object') {
          for (const [clientId, auth] of Object.entries(auths)) {
            if (clientId && !targets.has(clientId)) targets.set(clientId, auth?.sid);
          }
        }
      }
    } catch {
      // best effort
    }
  }
  const dispatched = [];
  for (const [clientId, sid] of targets.entries()) {
    try {
      const res = await dispatchBackchannelLogout({
        config,
        pool,
        getProvider,
        userId,
        clientId,
        sid,
        events: {
          'http://schemas.openid.net/event/backchannel-logout': {},
        },
      });
      if (res.dispatched) dispatched.push(clientId);
    } catch (err) {
      logger.warn(
        { err: errorFields(err), clientId, userId },
        'failed to dispatch backchannel logout on sign-out',
      );
    }
  }
  return dispatched;
}
