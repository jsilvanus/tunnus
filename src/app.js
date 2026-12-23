import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import express from 'express';
import { createInteractionRouter } from './web/interactions.js';
import { createInviteRouter } from './web/invite.js';
import { createRecoverRouter } from './web/recover.js';
import { createAccountRouter } from './web/account.js';
import { createProviderHolder } from './oidc/providerHolder.js';
import { securityHeaders } from './web/security.js';
import { createAdminRouter } from './admin/router.js';
import { activeAdminById } from './admin/auth.js';
import { loadSpec, readSpecText } from './admin/spec.js';
import { clientOperations } from './client/operations.js';
import { createApiClient } from './client/http.js';
import { createHealthRouter, PACKAGE_VERSION } from './health.js';
import { createPrivacyRouter } from './web/privacy.js';
import { createDiscoveryRouter } from './web/discovery.js';
import { createIntegrationsRouter } from './web/integrations.js';
import { createDirectoryRouter } from './web/directory.js';
import { createDiscoveryCors } from './web/discoveryCors.js';
import { createDiscoveryFederation } from './services/discoveryFederation.js';
import { createMailRelayRouter } from './web/mailRelay.js';
import { createSubjectLookupRouter } from './subjects/lookup.js';
import { createPushRouter } from './web/pushRelay.js';
import { createWebhookRouter } from './web/webhookRouter.js';
import { configureWebPush } from './push.js';
import { createMetrics } from './metrics.js';
import { setAuditMetrics } from './audit.js';
import { logger } from './logger.js';
import { requestLog } from './web/requestLog.js';
import { errorHandler } from './web/errorHandler.js';
import { ERROR_COPY_SCRIPT } from './web/pages.js';
import { createMcpHttpApp } from './mcp/http.js';
import { createMcpJwtVerifier } from './mcp/oauth.js';
import {
  clearDbMcpCommitList,
  executeDbMcpCommitList,
  getDbMcpState,
  setDbMcpLock,
  stageDbMcpAction,
} from './mcp/dbState.js';
import { findActiveToken } from './adminTokens.js';
import { loadJwks } from './oidc/keys.js';
import { findLocalLogoFile, findLocalFaviconFile, getMimeType } from './branding.js';

/**
 * Build the Express app. Everything is mounted under the issuer's path so a
 * reverse proxy can route a prefix without stripping it.
 * @param {{ config: import('./config.js').Config, pool: import('pg').Pool, mailer: import('./mail.js').Mailer }} deps
 * @param {{ validateResponses?: boolean }} [options]
 */
export async function createApp({ config, pool, mailer }, options = {}) {
  const validateResponses = options.validateResponses ?? config.adminValidateResponses;
  const metrics = createMetrics();
  setAuditMetrics(metrics);
  const holder = await createProviderHolder({ config, pool, metrics });
  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  app.use(requestLog(logger));

  const router = express.Router();
  router.use(securityHeaders(config));
  const logoFile = findLocalLogoFile(process.env.BRAND_LOGO_FILE);
  const logoBytes = logoFile && existsSync(logoFile) ? readFileSync(logoFile) : null;
  if (logoBytes && logoFile) {
    const ext = path.extname(logoFile).toLowerCase() || '.png';
    const mime = getMimeType(logoFile);
    const routes = ['/logo.png'];
    if (ext !== '.png') {
      routes.push(`/logo${ext}`);
    }
    router.get(routes, (_req, res) => {
      res.set('Cache-Control', 'public, max-age=86400');
      res.type(mime).send(logoBytes);
    });
  }

  const faviconFile = findLocalFaviconFile(process.env.BRAND_FAVICON_FILE);
  const faviconBytes = faviconFile && existsSync(faviconFile) ? readFileSync(faviconFile) : null;
  if (faviconBytes && faviconFile) {
    const ext = path.extname(faviconFile).toLowerCase() || '.ico';
    const mime = getMimeType(faviconFile);
    const routes = ['/favicon.ico'];
    if (ext !== '.ico') {
      routes.push(`/favicon${ext}`);
    }
    router.get(routes, (_req, res) => {
      res.set('Cache-Control', 'public, max-age=86400');
      res.type(mime).send(faviconBytes);
    });
  }
  router.get('/error-copy.js', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('application/javascript; charset=utf-8').send(ERROR_COPY_SCRIPT);
  });
  // The passkey script exists only while passkeys are on (docs/passkeys-plan.md).
  if (config.passkeys?.enabled === true) {
    const passkeysScript = readFileSync(
      new URL('./web/client/passkeys.js', import.meta.url),
      'utf8',
    );
    router.get('/passkeys.js', (_req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.type('application/javascript; charset=utf-8').send(passkeysScript);
    });
  }
  router.use(createHealthRouter({ pool, version: PACKAGE_VERSION }));
  router.use(metrics.router({ pool, token: config.metricsBearerToken }));
  router.use(createPrivacyRouter({ config }));
  const discoveryFederation =
    config.discoveryUpstreams.length > 0
      ? createDiscoveryFederation({
          upstreams: config.discoveryUpstreams,
          selfOrigin: new URL(config.issuer).origin,
        })
      : null;
  router.use(createDiscoveryCors({ allowedOrigins: config.discoveryCorsOrigins }));
  router.use(
    createDiscoveryRouter({
      pool,
      keyEncryptionSecret: config.keyEncryptionSecret,
      federation: discoveryFederation,
    }),
  );
  router.use(
    createIntegrationsRouter({
      pool,
      issuer: config.issuer,
      keyEncryptionSecret: config.keyEncryptionSecret,
    }),
  );
  router.use(
    createDirectoryRouter({
      pool,
      keyEncryptionSecret: config.keyEncryptionSecret,
      issuer: config.issuer,
    }),
  );
  router.use(createInteractionRouter({ config, pool, getProvider: () => holder.current, mailer }));
  // Invitations (docs/invitations-plan.md): the public pages of a link. 404 while INVITES_ENABLED is off.
  router.use(createInviteRouter({ config, pool }));
  // Account recovery (docs/invitations-plan.md, phase 4): /recover/:token. 404 while INVITES_ENABLED is off.
  router.use(createRecoverRouter({ config, pool, getProvider: () => holder.current }));
  router.get('/', (_req, res) => {
    res.redirect(302, `${config.basePath}/account`);
  });
  const verifyOAuthToken = config.mcp?.oauthEnabled
    ? createMcpJwtVerifier({
        issuer: config.issuer,
        audience: config.mcp.resourceUrl,
        fetchJwks: () => loadJwks(pool, config.keyEncryptionSecret),
      })
    : undefined;

  const adminRouter = createAdminRouter({
    config,
    pool,
    getClients: () => holder.clients,
    reloadKeys: holder.reload,
    getProvider: () => holder.current,
    validateResponses,
    verifyOAuthToken,
  });
  router.use('/admin/api/v1', adminRouter);

  const localFetch = createLocalAdminFetch(adminRouter, `${config.issuer}/admin/api/v1`);
  // The hosted MCP endpoint projects identities itself (src/mcp/server.js), so its in-process calls
  // are marked and the admin router skips its own mapping and projection for them.
  const mcpLocalFetch = createLocalAdminFetch(adminRouter, `${config.issuer}/admin/api/v1`, {
    identityProjectedByCaller: true,
  });
  const spec = loadSpec(readSpecText());
  const operations = clientOperations(spec);
  const opsById = new Map(operations.map((o) => [o.operationId, o]));

  /**
   * @param {any} op
   * @param {any} args
   * @param {any} user
   */
  const callAdminApi = async (op, args, user) => {
    // This in-process path skips the admin API's bearer check, so it applies the same check here,
    // read fresh (the session's user object can be stale).
    const admin = await activeAdminById(pool, user?.id);
    if (!admin.ok) throw new Error('Forbidden: admin only');
    const client = createApiClient({
      url: config.issuer,
      fetch: localFetch,
      admin: {
        userId: admin.user.id,
        user: admin.user,
        tokenId: 'internal',
        token: { label: 'web-account' },
      },
    });
    return client.call(op, args);
  };

  router.use(
    createAccountRouter({
      config,
      pool,
      getProvider: () => holder.current,
      mailer,
      callAdminApi,
      opsById,
      spec,
    }),
  );
  router.use(createMailRelayRouter({ pool, token: config.mailRelayToken, mailer }));
  router.use(
    createSubjectLookupRouter({
      pool,
      issuer: config.issuer,
      lookupResource: config.subjectLookupResource || `${config.issuer}/api/v1/subjects`,
      keyEncryptionSecret: config.keyEncryptionSecret,
      rateLimitPerMinute: config.subjectLookupRatePerMinute,
    }),
  );

  if (config.vapid?.publicKey && config.vapid?.privateKey) {
    configureWebPush({
      vapidPublicKey: config.vapid.publicKey,
      vapidPrivateKey: config.vapid.privateKey,
      vapidSubject: config.vapid.subject,
    });
  }

  router.use(
    createPushRouter({
      pool,
      token: config.mailRelayToken,
      vapidPublicKey: config.vapid?.publicKey || '',
    }),
  );

  router.use(
    createWebhookRouter({
      pool,
      token: config.mailRelayToken,
    }),
  );

  if (config.mcp?.enabled && verifyOAuthToken) {
    const mcpDbStore = {
      getState: (/** @type {string | undefined} */ userId) => getDbMcpState(pool, userId),
      stageAction: (/** @type {any} */ { userId, action, actor }) =>
        stageDbMcpAction(pool, { userId, action, actor }),
      clearCommitList: (/** @type {any} */ { userId, refuseLocked } = {}) =>
        clearDbMcpCommitList(pool, { userId, refuseLocked }),
      setLock: (/** @type {any} */ { userId, locked }) => setDbMcpLock(pool, { userId, locked }),
      executeCommitList: (/** @type {any} */ { userId, callApi }) =>
        executeDbMcpCommitList(pool, { userId, callApi, opsById }),
    };
    router.use(
      createMcpHttpApp({
        spec,
        url: config.issuer,
        fetch: mcpLocalFetch,
        identityPool: pool,
        stateStore: mcpDbStore,
        issuer: config.issuer,
        accountUrl: `${config.issuer}/account/changes`,
        resolveTokenUser: async (token) => {
          const found = await findActiveToken(pool, token);
          if (!found.ok) return { ok: false, reason: found.reason };
          return {
            ok: true,
            user: found.user,
            token: /** @type {{ id: string, label?: string }} */ (found.token),
          };
        },
        oauth: {
          resourceUrl: config.mcp.resourceUrl,
          authorizationServerUrl: config.issuer,
          resourceMetadataUrl: `${config.issuer}/.well-known/oauth-protected-resource/mcp`,
          verifyToken: verifyOAuthToken,
          isActiveAdmin: async (/** @type {string} */ userId) =>
            (await activeAdminById(pool, userId)).ok,
        },
      }),
    );
  }

  // The provider's callback is built once per provider instance, not per request.
  let callbackFor = /** @type {import('oidc-provider').Provider | undefined} */ (undefined);
  let callback = /** @type {any} */ (undefined);
  const providerCallback = (
    /** @type {any} */ req,
    /** @type {any} */ res,
    /** @type {any} */ next,
  ) => {
    const current = holder.current;
    if (current !== callbackFor) {
      callbackFor = current;
      callback = current.callback();
    }
    callback(req, res, next);
  };

  if (config.mcp?.oauthEnabled) {
    // RFC 8414 authorization server metadata alias for MCP clients such as ChatGPT.
    router.get('/.well-known/oauth-authorization-server', (req, res, next) => {
      req.url = '/.well-known/openid-configuration';
      providerCallback(req, res, next);
    });
  }

  router.use(providerCallback);
  router.use(errorHandler({ config, logger }));
  app.use(config.basePath || '/', router);
  return { app, provider: holder.current, holder, metrics };
}

/**
 * In-process fetch adapter for dispatching `/admin/api/v1` calls directly to `adminRouter`.
 * `identityProjectedByCaller`: the caller maps and projects user references itself (the hosted MCP
 * endpoint). Set on the request object in code only, never from an HTTP header, so a client cannot
 * set it.
 * @param {express.Router} adminRouter
 * @param {string} adminBaseUrl
 * @param {{ identityProjectedByCaller?: boolean }} [options]
 * @returns {typeof globalThis.fetch}
 */
export function createLocalAdminFetch(adminRouter, adminBaseUrl, options = {}) {
  const basePath = new URL(adminBaseUrl).pathname.replace(/\/+$/, '');
  const localApp = express();
  localApp.disable('x-powered-by');
  localApp.use(adminRouter);
  return async (targetUrl, init = {}) => {
    const parsed = new URL(String(targetUrl));
    const relUrl = parsed.pathname.slice(basePath.length) + parsed.search;
    const bodyBuf = init.body != null ? Buffer.from(String(init.body)) : Buffer.alloc(0);
    const socket = new PassThrough();
    Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });
    const req = new http.IncomingMessage(/** @type {any} */ (socket));
    if (/** @type {any} */ (init).admin) {
      /** @type {any} */ (req).admin = /** @type {any} */ (init).admin;
    }
    if (options.identityProjectedByCaller) {
      /** @type {any} */ (req).identityProjectedByCaller = true;
    }
    // An internal read (a check or a description, see src/client/http.js) is not audited. Set here, in
    // process, from the fetch init: a request header cannot set it.
    if (/** @type {any} */ (init).internalRead) {
      /** @type {any} */ (req).internalRead = true;
    }
    req.method = init.method ?? 'GET';
    req.url = relUrl || '/';
    req.headers = {
      ...Object.fromEntries(
        Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      ),
      ...(bodyBuf.length ? { 'content-length': String(bodyBuf.length) } : {}),
    };
    const res = new http.ServerResponse(req);
    /** @type {Buffer[]} */
    const chunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    res.write = (/** @type {any} */ chunk, /** @type {any} */ ...rest) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return origWrite(chunk, ...rest);
    };
    return await new Promise((resolve) => {
      res.end = (/** @type {any} */ chunk, /** @type {any} */ ...rest) => {
        if (chunk && typeof chunk !== 'function') {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
        origEnd(chunk, ...rest);
        const text = Buffer.concat(chunks).toString('utf8');
        const rawHeaders = res.getHeaders();
        /** @type {Record<string, string>} */
        const headers = {};
        for (const [k, v] of Object.entries(rawHeaders)) {
          if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
        }
        resolve(
          new Response(res.statusCode === 204 ? null : text, {
            status: res.statusCode,
            headers,
          }),
        );
        return res;
      };
      localApp(/** @type {any} */ (req), /** @type {any} */ (res));
      if (bodyBuf.length) req.push(bodyBuf);
      req.push(null);
    });
  };
}
