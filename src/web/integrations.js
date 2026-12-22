import express from 'express';
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { loadJwks } from '../oidc/keys.js';
import { parseClientCredentials, authenticateOidcClient } from '../services/clientAuth.js';
import {
  IntegrationError,
  deleteIntegration,
  deleteIntegrationByProviderRef,
  listUserIntegrations,
  upsertIntegration,
} from '../integrations/store.js';

/**
 * @param {string} segment
 */
function decodeJsonSegment(segment) {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

/**
 * Verify a user-bound RS256 JWT issued by this Tunnus instance.
 * @param {string} token
 * @param {{ issuer: string, getJwks: (force?: boolean) => Promise<{ keys: any[] }> }} opts
 */
async function verifyUserJwt(token, { issuer, getJwks }) {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) {
    return { ok: false, reason: 'malformed' };
  }
  let header;
  let claims;
  try {
    header = decodeJsonSegment(parts[0]);
    claims = decodeJsonSegment(parts[1]);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!header || typeof header !== 'object' || header.alg !== 'RS256') {
    return { ok: false, reason: 'unsupported_alg' };
  }
  if (!claims || typeof claims !== 'object') {
    return { ok: false, reason: 'malformed' };
  }

  let jwks = await getJwks(false);
  let jwk = Array.isArray(jwks?.keys)
    ? jwks.keys.find((k) => k && k.kty === 'RSA' && (!header.kid || k.kid === header.kid))
    : undefined;
  if (!jwk) {
    jwks = await getJwks(true);
    jwk = Array.isArray(jwks?.keys)
      ? jwks.keys.find((k) => k && k.kty === 'RSA' && (!header.kid || k.kid === header.kid))
      : undefined;
  }
  if (!jwk) return { ok: false, reason: 'unknown_key' };

  try {
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    const sig = Buffer.from(parts[2], 'base64url');
    const valid = cryptoVerify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, sig);
    if (!valid) return { ok: false, reason: 'bad_signature' };
  } catch {
    return { ok: false, reason: 'bad_signature' };
  }

  const ts = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp <= ts) {
    return { ok: false, reason: 'expired' };
  }
  if (typeof claims.nbf === 'number' && claims.nbf > ts) {
    return { ok: false, reason: 'not_active' };
  }
  if (claims.iss !== issuer) {
    return { ok: false, reason: 'bad_issuer' };
  }
  if (typeof claims.sub !== 'string' || !claims.sub) {
    return { ok: false, reason: 'missing_sub' };
  }

  return { ok: true, sub: claims.sub, claims };
}

/**
 * Connected-Integrations Router (`/api/v1/integrations`).
 * Requires both OIDC client authentication (`X-Client-Id` / `X-Client-Secret`) and a verified
 * user-bound Bearer JWT (`Authorization: Bearer <token>`).
 * @param {{
 *   pool: import('pg').Pool,
 *   issuer: string,
 *   keyEncryptionSecret?: string,
 *   fetchJwks?: () => Promise<{ keys: any[] }>,
 * }} deps
 */
export function createIntegrationsRouter({ pool, issuer, keyEncryptionSecret, fetchJwks }) {
  const router = express.Router();
  const parseJson = express.json({ limit: '64kb' });

  /** @type {{ keys: any[] } | undefined} */
  let cachedJwks;
  let fetchedAt = 0;

  /** @param {boolean} [forceRefresh] */
  async function getJwks(forceRefresh = false) {
    if (!forceRefresh && cachedJwks && Date.now() - fetchedAt < 60_000) return cachedJwks;
    if (fetchJwks) {
      cachedJwks = await fetchJwks();
    } else if (keyEncryptionSecret) {
      cachedJwks = await loadJwks(pool, keyEncryptionSecret);
    } else {
      cachedJwks = { keys: [] };
    }
    fetchedAt = Date.now();
    return cachedJwks;
  }

  /**
   * @typedef {import('express').Request & { client: { clientId: string }, userId: string }} IntegrationRequest
   */

  /** @type {import('express').RequestHandler} */
  const requireClientAndUser = async (req, res, next) => {
    if (!keyEncryptionSecret) {
      return res.status(500).json({
        error: 'server_error',
        message: 'Client authentication secret not configured',
      });
    }

    const creds = parseClientCredentials(req);
    if (!creds) {
      return res.status(401).json({
        error: 'invalid_client',
        message: 'Client credentials required (X-Client-Id / X-Client-Secret)',
      });
    }

    const clientAuth = await authenticateOidcClient(
      pool,
      keyEncryptionSecret,
      creds.clientId,
      creds.clientSecret,
    );
    if (!clientAuth.ok) {
      return res.status(clientAuth.status).json({
        error: clientAuth.error,
        message: clientAuth.message,
      });
    }

    const authHeader = String(req.headers.authorization ?? '');
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return res.status(401).json({
        error: 'unauthorized',
        message: 'User-bound Bearer access token required',
      });
    }

    const jwtRes = await verifyUserJwt(match[1].trim(), { issuer, getJwks });
    if (!jwtRes.ok || !jwtRes.sub) {
      return res.status(401).json({
        error: 'invalid_token',
        message: `Invalid user token (${jwtRes.reason})`,
      });
    }

    // Client integrations are a person's own settings; an agent's token gets nothing here.
    if (jwtRes.claims?.account_type === 'agent') {
      return res.status(403).json({
        error: 'forbidden',
        message: 'Agent accounts cannot hold client integrations',
      });
    }

    const tokenClient = jwtRes.claims?.azp || jwtRes.claims?.client_id;
    if (tokenClient && tokenClient !== clientAuth.client.clientId) {
      return res.status(403).json({
        error: 'forbidden',
        message: 'Token client does not match authenticated client',
      });
    }

    const ireq = /** @type {IntegrationRequest} */ (req);
    ireq.client = clientAuth.client;
    ireq.userId = jwtRes.sub;
    next();
  };

  /**
   * @param {(req: IntegrationRequest, res: import('express').Response, next: import('express').NextFunction) => Promise<unknown>} handler
   * @returns {import('express').RequestHandler}
   */
  const wrap = (handler) =>
    /** @type {import('express').RequestHandler} */ (/** @type {unknown} */ (handler));

  router.get(
    '/api/v1/integrations',
    requireClientAndUser,
    wrap(async (req, res, next) => {
      try {
        const integrations = await listUserIntegrations(pool, req.userId, {
          clientId: req.client.clientId,
        });
        res.json({ integrations });
      } catch (err) {
        next(err);
      }
    }),
  );

  /**
   * @param {IntegrationRequest} req
   * @param {import('express').Response} res
   * @param {import('express').NextFunction} next
   */
  const handlePut = async (req, res, next) => {
    try {
      const rawBody = req.body && typeof req.body === 'object' ? { ...req.body } : {};
      const claimedSub = rawBody.sub ?? rawBody.user_id;
      if (claimedSub !== undefined && claimedSub !== req.userId) {
        return res.status(403).json({
          error: 'forbidden',
          message: 'Cannot register integration for another user subject',
        });
      }
      delete rawBody.sub;
      delete rawBody.user_id;

      if (req.params.provider) rawBody.provider = String(req.params.provider);
      if (req.params.connectionRef) rawBody.connection_ref = String(req.params.connectionRef);

      const { integration, created } = await upsertIntegration(pool, {
        userId: req.userId,
        clientId: req.client.clientId,
        body: rawBody,
      });
      res.status(created ? 201 : 200).json(integration);
    } catch (err) {
      if (err instanceof IntegrationError) {
        const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
        return res.status(status).json({ error: err.code, message: err.message });
      }
      next(err);
    }
  };

  router.put('/api/v1/integrations', parseJson, requireClientAndUser, wrap(handlePut));
  router.put(
    '/api/v1/integrations/:provider/:connectionRef',
    parseJson,
    requireClientAndUser,
    wrap(handlePut),
  );

  router.delete(
    '/api/v1/integrations/:provider/:connectionRef',
    requireClientAndUser,
    wrap(async (req, res, next) => {
      try {
        const deleted = await deleteIntegrationByProviderRef(pool, {
          userId: req.userId,
          clientId: req.client.clientId,
          provider: String(req.params.provider),
          connectionRef: String(req.params.connectionRef),
        });
        if (!deleted) {
          return res.status(404).json({ error: 'not_found', message: 'Integration not found' });
        }
        res.status(204).end();
      } catch (err) {
        next(err);
      }
    }),
  );

  router.delete(
    '/api/v1/integrations/:id',
    requireClientAndUser,
    wrap(async (req, res, next) => {
      try {
        const deleted = await deleteIntegration(pool, {
          userId: req.userId,
          clientId: req.client.clientId,
          integrationId: String(req.params.id),
        });
        if (!deleted) {
          return res.status(404).json({ error: 'not_found', message: 'Integration not found' });
        }
        res.status(204).end();
      } catch (err) {
        next(err);
      }
    }),
  );

  return router;
}
