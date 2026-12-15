import express from 'express';
import { createHash } from 'node:crypto';
import {
  getDiscoveryCatalog,
  getService,
  putClientService,
  deleteClientService,
  touchServiceHeartbeat,
} from '../services/store.js';
import { parseClientCredentials, authenticateOidcClient } from '../services/clientAuth.js';
import { ServiceError, ENVIRONMENT_PATTERN } from '../services/validate.js';
import { readIncomingHops } from '../services/discoveryFederation.js';

/**
 * Service Discovery Router.
 * Public catalog mounted at `/api/v1/discovery` and `/discovery`.
 * Client self-registration mounted at `/api/v1/discovery/services/:serviceId`.
 * When `federation` is given, the public catalog also includes services from upstream Tunnus instances.
 *
 * @param {{
 *   pool: import('pg').Pool,
 *   keyEncryptionSecret?: string,
 *   federation?: { merge: (catalog: any, query: { incomingHops: number, type?: string, venue?: string, capability?: string, environment?: string }) => Promise<any> } | null,
 * }} deps
 */
export function createDiscoveryRouter({ pool, keyEncryptionSecret, federation = null }) {
  const router = express.Router();
  const parseJson = express.json({ limit: '100kb' });

  /**
   * Request after requireClientAuth has authenticated the OIDC client.
   * @typedef {import('express').Request & { client: { clientId: string } }} ClientRequest
   */

  /**
   * Adapts a handler that runs behind requireClientAuth to the Express RequestHandler type.
   * @param {(req: ClientRequest, res: import('express').Response, next: import('express').NextFunction) => Promise<unknown>} handler
   * @returns {import('express').RequestHandler}
   */
  const afterClientAuth = (handler) =>
    /** @type {import('express').RequestHandler} */ (/** @type {unknown} */ (handler));

  /** @type {import('express').RequestHandler} */
  const requireClientAuth = async (req, res, next) => {
    if (!keyEncryptionSecret) {
      return res.status(500).json({
        error: 'server_error',
        message: 'Client authentication secret not configured',
      });
    }

    const creds = parseClientCredentials(req);
    if (!creds) {
      res.set('WWW-Authenticate', 'Basic realm="Service Discovery Registration"');
      return res.status(401).json({
        error: 'invalid_client',
        message: 'Client credentials required (Basic auth or X-Client-Id / X-Client-Secret)',
      });
    }

    const result = await authenticateOidcClient(
      pool,
      keyEncryptionSecret,
      creds.clientId,
      creds.clientSecret,
    );

    if (!result.ok) {
      if (result.status === 401) {
        res.set('WWW-Authenticate', 'Basic realm="Service Discovery Registration"');
      }
      return res.status(result.status).json({
        error: result.error,
        message: result.message,
      });
    }

    /** @type {ClientRequest} */ (req).client = result.client;
    next();
  };

  /** @type {import('express').RequestHandler} */
  const handleDiscovery = async (req, res, next) => {
    try {
      const type =
        typeof req.params.type === 'string'
          ? req.params.type
          : typeof req.query.type === 'string'
            ? req.query.type
            : undefined;
      const venue = typeof req.query.venue === 'string' ? req.query.venue : undefined;
      const capability =
        typeof req.query.capability === 'string' ? req.query.capability : undefined;
      let environment;
      if (req.query.environment !== undefined) {
        if (
          typeof req.query.environment !== 'string' ||
          !ENVIRONMENT_PATTERN.test(req.query.environment)
        ) {
          return res.status(400).json({
            error: 'invalid_request',
            message: 'environment must be 1-32 chars matching ^[a-z0-9_-]+$',
          });
        }
        environment = req.query.environment;
      }

      let freshSeconds;
      if (req.query.fresh !== undefined) {
        const n = Number(req.query.fresh);
        if (!Number.isInteger(n) || n < 1 || n > 86400) {
          return res.status(400).json({
            error: 'invalid_request',
            message: 'fresh must be a whole number of seconds from 1 to 86400',
          });
        }
        freshSeconds = n;
      }

      let catalog = await getDiscoveryCatalog(pool, {
        type,
        venue,
        capability,
        environment,
        freshSeconds,
      });
      if (federation) {
        catalog = await federation.merge(catalog, {
          incomingHops: readIncomingHops(req.headers),
          type,
          venue,
          capability,
          environment,
        });
      }

      // Federated content can change without the local updated_at changing, so hash the body then.
      const etag = federation
        ? `W/"${createHash('sha256').update(JSON.stringify(catalog)).digest('base64url').slice(0, 32)}"`
        : `W/"${Buffer.from(catalog.updated_at).toString('base64url')}"`;
      res.set('ETag', etag);
      res.set('Cache-Control', 'public, max-age=10, stale-while-revalidate=60');

      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }

      res.json(catalog);
    } catch (err) {
      next(err);
    }
  };

  /** @type {import('express').RequestHandler} */
  const handleGetService = async (req, res, next) => {
    try {
      const service = await getService(pool, String(req.params.serviceId));
      if (!service || service.disabled) {
        return res.status(404).json({
          error: 'not_found',
          message: `Service '${String(req.params.serviceId)}' not found`,
        });
      }
      res.json(service);
    } catch (err) {
      if (err instanceof ServiceError) {
        return res.status(err.code === 'not_found' ? 404 : 400).json({
          error: err.code,
          message: err.message,
        });
      }
      next(err);
    }
  };

  /** @type {(req: ClientRequest, res: import('express').Response, next: import('express').NextFunction) => Promise<unknown>} */
  const handlePutService = async (req, res, next) => {
    try {
      const serviceId = String(req.params.serviceId);
      const body = req.body || {};
      const { service, created } = await putClientService(pool, serviceId, body, {
        clientId: req.client.clientId,
      });
      res.status(created ? 201 : 200).json(service);
    } catch (err) {
      if (err instanceof ServiceError) {
        const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
        return res.status(status).json({
          error: err.code,
          message: err.message,
        });
      }
      next(err);
    }
  };

  /** @type {(req: ClientRequest, res: import('express').Response, next: import('express').NextFunction) => Promise<unknown>} */
  const handleDeleteService = async (req, res, next) => {
    try {
      const serviceId = String(req.params.serviceId);
      const deleted = await deleteClientService(pool, serviceId, {
        clientId: req.client.clientId,
      });
      if (!deleted) {
        return res.status(404).json({
          error: 'not_found',
          message: `Service '${serviceId}' not found`,
        });
      }
      res.status(204).end();
    } catch (err) {
      if (err instanceof ServiceError) {
        const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
        return res.status(status).json({
          error: err.code,
          message: err.message,
        });
      }
      next(err);
    }
  };

  /** @type {(req: ClientRequest, res: import('express').Response, next: import('express').NextFunction) => Promise<unknown>} */
  const handleHeartbeat = async (req, res, next) => {
    try {
      const serviceId = String(req.params.serviceId);
      const service = await touchServiceHeartbeat(pool, serviceId, {
        clientId: req.client.clientId,
      });
      res.json({ ok: true, updated_at: service.updated_at });
    } catch (err) {
      if (err instanceof ServiceError) {
        const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
        return res.status(status).json({
          error: err.code,
          message: err.message,
        });
      }
      next(err);
    }
  };

  // Public discovery endpoints
  router.get('/api/v1/discovery', handleDiscovery);
  router.get('/api/v1/discovery/services/:serviceId', handleGetService);
  router.get('/api/v1/discovery/:type', handleDiscovery);
  router.get('/discovery', handleDiscovery);
  router.get('/discovery/services/:serviceId', handleGetService);

  // Authenticated OIDC client self-registration endpoints
  router.put(
    '/api/v1/discovery/services/:serviceId',
    parseJson,
    requireClientAuth,
    afterClientAuth(handlePutService),
  );
  router.delete(
    '/api/v1/discovery/services/:serviceId',
    requireClientAuth,
    afterClientAuth(handleDeleteService),
  );
  router.post(
    '/api/v1/discovery/services/:serviceId/heartbeat',
    requireClientAuth,
    afterClientAuth(handleHeartbeat),
  );
  router.put(
    '/discovery/services/:serviceId',
    parseJson,
    requireClientAuth,
    afterClientAuth(handlePutService),
  );
  router.delete(
    '/discovery/services/:serviceId',
    requireClientAuth,
    afterClientAuth(handleDeleteService),
  );
  router.post(
    '/discovery/services/:serviceId/heartbeat',
    requireClientAuth,
    afterClientAuth(handleHeartbeat),
  );

  return router;
}
