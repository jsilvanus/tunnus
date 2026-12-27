import express from 'express';
import { audit } from '../audit.js';
import { errorFields, logger } from '../logger.js';
import {
  createIdentityContext,
  EMAIL_ADDRESS_PATTERN,
  getMcpIdentitySettings,
  mapOperationInput,
  projectOperationOutput,
  recordPseudonymLookup,
} from '../mcp/identity.js';

import { AgentAccountError, isAgentAccountDbError } from '../agentRules.js';
import { agentAccountRefused } from './handlerHelpers.js';
import { createAdminAuth } from './auth.js';
import { AdminError, errorBody, sendError } from './errors.js';
import { listOperations, loadSpec, readSpecText, stagedOnlyOperationIds } from './spec.js';
import { clientOperations } from '../client/operations.js';
import { createSpecValidators } from './validate.js';
import { handlers as allHandlers } from './handlers/index.js';

const INTERNAL = errorBody('internal', 'Internal error');

/**
 * Admin API router, mounted at `<issuer>/admin/api/v1`. One route per operation in openapi.yaml.
 * @param {{
 *   config: import('../config.js').Config,
 *   pool: import('pg').Pool,
 *   clients?: Record<string, any>[],
 *   getClients?: () => Record<string, any>[],
 *   reloadKeys: () => Promise<void>,
 *   getProvider?: () => any | any,
 *   validateResponses?: boolean,
 *   verifyOAuthToken?: (token: string) => Promise<{ ok: true, sub: string, claims?: Record<string, any> } | { ok: false, reason: string }>,
 * }} deps
 * @returns {express.Router}
 */
export function createAdminRouter({
  config,
  pool,
  clients,
  getClients,
  reloadKeys,
  getProvider,
  validateResponses = config.adminValidateResponses,
  verifyOAuthToken,
}) {
  const specText = readSpecText();
  const spec = loadSpec(specText);
  const stagedOnly = stagedOnlyOperationIds(spec);
  const operations = listOperations(spec).filter((op) => !stagedOnly.has(op.operationId));
  const clientOpMap = new Map(clientOperations(spec).map((cop) => [cop.operationId, cop]));
  const handlers = /** @type {Record<string, (ctx: any) => Promise<any>>} */ (allHandlers);

  const declared = new Set(operations.map((op) => op.operationId));
  const missing = [...declared].filter((id) => typeof handlers[id] !== 'function');
  const orphaned = Object.keys(handlers).filter((id) => !declared.has(id));
  if (missing.length || orphaned.length) {
    throw new Error(
      `admin handlers do not match openapi.yaml: missing ${missing.join(', ') || 'none'}; ` +
        `without operation ${orphaned.join(', ') || 'none'}`,
    );
  }

  const validators = createSpecValidators(spec, operations);
  const parseJson = express.json({ limit: '100kb' });

  /**
   * Parse a JSON body; malformed or oversized bodies get a 400 in the API's error shape.
   * @type {import('express').RequestHandler}
   */
  const jsonBody = (req, res, next) => {
    parseJson(req, res, (/** @type {any} */ err) => {
      if (err) {
        const message =
          err.type === 'entity.too.large' ? 'Request body too large' : 'Invalid JSON body';
        return void sendError(res, 400, 'invalid_request', message);
      }
      next();
    });
  };

  /**
   * Validate the request body against the operation. Returns the body, with defaults applied.
   * An empty request has no body even when it declares a JSON content type (express.json gives {}).
   * @param {import('./spec.js').Operation} op
   * @param {any} v
   * @param {express.Request} req
   */
  function bodyOf(op, v, req) {
    const sent =
      Number(req.headers['content-length'] ?? 0) > 0 ||
      req.headers['transfer-encoding'] !== undefined;
    if (!sent) {
      if (op.requestBodyRequired)
        throw invalid('Request body required', [{ path: '/', message: 'required' }]);
      return undefined;
    }
    if (!op.hasRequestBody)
      throw invalid('Request body not allowed', [{ path: '/', message: 'no body expected' }]);
    if (req.body === undefined) {
      throw invalid('Request body must be JSON', [
        { path: '/', message: 'expected application/json' },
      ]);
    }
    return checked(v.body(req.body), req.body);
  }

  /**
   * @param {string} message
   * @param {{ path: string, message: string }[]} [details]
   */
  function invalid(message, details) {
    return new AdminError(400, 'invalid_request', message, details);
  }

  /**
   * @template T
   * @param {{ ok: true } | { ok: false, details: { path: string, message: string }[] }} result
   * @param {T} [data]
   * @returns {T}
   */
  function checked(result, data) {
    if (!result.ok) throw invalid('Invalid request', result.details);
    return /** @type {T} */ (data);
  }

  /**
   * Run one operation: validate, map references, call the handler, project, audit, validate, send.
   * @param {import('./spec.js').Operation} op
   * @param {express.Request} req
   * @param {express.Response} res
   */
  async function run(op, req, res) {
    const v = validators.get(op.operationId);
    const handler = handlers[op.operationId];
    const clientOp = /** @type {import('../client/operations.js').ClientOperation} */ (
      clientOpMap.get(op.operationId) ?? op
    );
    /** @type {import('./types.js').AdminRequest['admin'] & { clientId?: string | null }} */
    const actor = /** @type {import('./types.js').AdminRequest} */ (req).admin;
    // Set in code by the hosted MCP endpoint (createLocalAdminFetch), which maps inputs and projects
    // outputs itself; the admin router then skips only those two steps. Scope, mode and checks stay.
    const callerProjects = /** @type {any} */ (req).identityProjectedByCaller === true;
    /** @type {number} */
    let status;
    /** @type {unknown} */
    let body;
    /** @type {string | null} */
    let errorCode = null;
    /** @type {{ targetType?: string, targetId?: string, details?: Record<string, unknown> }} */
    let target = {};

    /** @type {{ ownerUserId: string, authKind: 'admin_token' | 'oauth', authClientKey: string } | null} */
    let identityScope = null;
    /** @type {'open' | 'pseudo_ref' | 'ref_only'} */
    let identityMode = 'open';
    if (actor?.tokenId) {
      identityScope = {
        ownerUserId: actor.userId,
        authKind: 'admin_token',
        authClientKey: actor.tokenId,
      };
    } else if (actor?.clientId) {
      identityScope = {
        ownerUserId: actor.userId,
        authKind: 'oauth',
        authClientKey: actor.clientId,
      };
    } else if (actor?.userId) {
      identityScope = {
        ownerUserId: actor.userId,
        authKind: 'admin_token',
        authClientKey: actor.userId,
      };
    }
    // The web commit route runs the staged list in-process as 'internal'. It has no mode row, so it
    // reads as 'open', but it accepts only plain ids and `subject:` values (see resolveInput).
    const internalCommit = actor?.tokenId === 'internal';
    // An MCP client: the hosted endpoint (projects for itself) or a local program that sends the
    // `Tunnus-Client: mcp` header. The header can only make a credential without a mode stricter.
    const mcpCaller =
      !internalCommit &&
      (callerProjects || String(req.headers['tunnus-client'] ?? '').trim() === 'mcp');
    const internalRead =
      /** @type {any} */ (req).internalRead === true && String(op.method).toLowerCase() === 'get';
    /** @type {import('../mcp/identity.js').IdentityCall | null} */
    let identity = null;

    try {
      // Fail closed: if the identity mode cannot be read, the request gets the normal 500 rather than
      // silently running in 'open' mode.
      if (identityScope)
        identityMode = await getMcpIdentitySettings(pool, identityScope, { mcp: mcpCaller });
      const restricted = identityMode !== 'open';

      const sessionHeader = req.headers['tunnus-identity-session'];
      if (typeof sessionHeader === 'string' && sessionHeader.length > 200) {
        throw invalid('Invalid request', [
          { path: '/tunnus-identity-session', message: 'at most 200 characters' },
        ]);
      }
      if (identityScope) {
        const ictx = await createIdentityContext(pool, {
          scope: identityScope,
          mode: identityMode,
          sessionKey: typeof sessionHeader === 'string' ? sessionHeader : 'default',
        });
        identity = ictx.begin();
      }

      const params = { ...req.params };
      const query = { ...req.query };

      if (restricted) {
        if (!clientOp.restricted) {
          throw new AdminError(
            403,
            'forbidden',
            'This operation is not available in restricted identity mode',
          );
        }
        // Hidden and sensitive parameters are refused, not ignored, so a client cannot search by them.
        for (const p of clientOp.queryParams ?? []) {
          if (p.restrictedHidden && query[p.name] !== undefined) {
            if (p.sensitiveUserSearch) {
              throw invalid(
                'Search by direct email or name is disabled in restricted identity mode',
                [{ path: `/${p.name}`, message: 'disallowed in restricted identity mode' }],
              );
            }
            throw invalid('Invalid request', [
              { path: `/${p.name}`, message: 'not available in restricted identity mode' },
            ]);
          }
        }
      }

      const paramCheck = v.params(params);
      if (!paramCheck.ok) throw invalid('Invalid request', paramCheck.details);
      const queryCheck = v.query(query);
      if (!queryCheck.ok) throw invalid('Invalid request', queryCheck.details);
      const requestBody = bodyOf(op, v, req);

      let mappedParams = params;
      let mappedBody = requestBody;
      // Every caller's user references are mapped (open mode passes plain ids through unchanged).
      if (!callerProjects) {
        try {
          const mapped = await mapOperationInput(clientOp, params, requestBody, (val, options) =>
            resolveInput(val, options),
          );
          mappedParams = mapped.params;
          mappedBody = mapped.body;
        } catch (err) {
          if (err instanceof AdminError) throw err;
          const errCode = /** @type {{ code?: string } | null | undefined} */ (err)?.code;
          if (errCode === 'target_already_linked') {
            throw new AdminError(
              409,
              'conflict',
              'This identity is already linked to a Tunnus account',
            );
          }
          throw invalid(
            errCode === 'target_not_linked'
              ? 'This identity is not linked to a Tunnus account'
              : errCode === 'identity_session_required'
                ? 'This client keeps no session, so it cannot use references'
                : 'Unknown, expired, or invalid user reference',
          );
        }
      }

      // Every read that names a person by pseudonym is audited, before its answer is made.
      if (restricted && identity && !internalRead && String(op.method).toLowerCase() === 'get') {
        for (const lookup of identity.lookups) {
          await recordPseudonymLookup(pool, {
            ownerUserId: actor.userId,
            userId: lookup.userId,
            pseudonymId: lookup.pseudonymId,
            operation: op.operationId,
            ip: req.ip ?? null,
          });
        }
      }

      const result =
        (await handler({
          req,
          pool,
          config,
          clients: getClients ? getClients() : (clients ?? []),
          getClients,
          actor: { userId: actor.userId, tokenId: actor.tokenId, clientId: actor.clientId },
          identityScope,
          identityMode,
          identity,
          identitySession: { hash: identity?.sessionHash ?? null },
          ip: req.ip ?? null,
          params: mappedParams,
          query,
          body: mappedBody,
          reloadKeys,
          getProvider,
        })) ?? {};
      status = result.status ?? 200;
      body = status === 204 ? undefined : result.body;
      target = result.audit ?? {};

      if (restricted && identity && !callerProjects && status < 300 && body !== undefined) {
        body = await projectOperationOutput(clientOp, body, {
          represent: (userId, options) =>
            /** @type {any} */ (identity).representUser(userId, options),
          representInvitation: (invitationId) =>
            /** @type {any} */ (identity).representInvitation(invitationId),
          ownerUserId: actor.userId,
        });
      }
    } catch (caught) {
      // A person's right given to an agent: the handler's check or the database trigger (migration 023).
      const err =
        caught instanceof AgentAccountError || isAgentAccountDbError(caught)
          ? agentAccountRefused()
          : caught;
      if (err instanceof AdminError) {
        status = err.status;
        let msg = err.message;
        if (identityMode !== 'open') {
          msg = msg.replace(EMAIL_ADDRESS_PATTERN, '[redacted]');
          msg = msg.replace(
            /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
            '[redacted]',
          );
        }
        body = errorBody(err.code, msg, identityMode === 'open' ? err.details : undefined);
        errorCode = err.code;
      } else {
        logger.error(
          { operationId: op.operationId, err: errorFields(err) },
          'admin handler failed',
        );
        status = 500;
        body = INTERNAL;
        errorCode = 'internal';
      }
    }

    if (validateResponses && identityMode === 'open' && errorCode !== 'internal') {
      const check = v.response(status, body);
      if (!check.ok) {
        logger.error(
          { operationId: op.operationId, status, details: check.details },
          'admin response does not match openapi.yaml',
        );
        status = 500;
        body = INTERNAL;
        errorCode = 'internal';
      }
    }
    if (
      validateResponses &&
      identityMode !== 'open' &&
      !callerProjects &&
      errorCode === null &&
      status < 300 &&
      body !== undefined
    ) {
      const check = v.restrictedResponse ? v.restrictedResponse(body) : null;
      if (check && !check.ok) {
        logger.error(
          { operationId: op.operationId, status, details: check.details },
          'restricted admin response does not match openapi.yaml',
        );
        status = 500;
        body = INTERNAL;
        errorCode = 'internal';
      }
    }

    // Internal reads (set in process for the checks and descriptions of staged entries) are not
    // audited; every read a client makes is.
    try {
      if (!internalRead)
        await audit(pool, {
          actorUserId: actor.userId,
          action: `admin.${op.operationId}`,
          targetType: target.targetType,
          targetId: target.targetId,
          ip: req.ip ?? null,
          details:
            errorCode === null ? { status, ...target.details } : { status, error: errorCode },
        });
    } catch (err) {
      logger.error(
        { operationId: op.operationId, err: errorFields(err) },
        'admin audit write failed',
      );
      status = 500;
      body = INTERNAL;
    }

    if (status === 204) return void res.status(204).end();
    res.status(status).json(body);

    /**
     * How a user reference in a request is resolved for this caller.
     * @param {string} val
     * @param {{ allowUnlinked?: boolean }} [options]
     * @returns {Promise<any>}
     */
    async function resolveInput(val, options = {}) {
      if (typeof val !== 'string') throw invalid('Invalid request');
      if (val.startsWith('subject:')) {
        // Only the internal commit path passes a stored subject on (createUser), and only where an
        // unlinked identity may be used.
        if (internalCommit && options.allowUnlinked) return val;
        throw invalid('Unknown, expired, or invalid user reference');
      }
      if (internalCommit) {
        // Entries staged by older versions carry pseudo:/ref: strings; they must be staged again.
        if (val.startsWith('pseudo:') || val.startsWith('ref:') || val === 'self') {
          throw invalid('A staged entry uses a reference from an older version; stage it again');
        }
        return val;
      }
      if (identityMode === 'ref_only' && val.startsWith('pseudo:')) {
        throw invalid('Pseudonym inputs are not allowed in ref_only mode');
      }
      const isReference = val.startsWith('pseudo:') || val.startsWith('ref:');
      if (identityMode === 'open') {
        if (val === 'self') {
          throw invalid('Invalid request', [
            { path: '/', message: 'self is only available in restricted identity modes' },
          ]);
        }
        if (!isReference) return val;
      }
      return identity?.resolveUser(val, options);
    }
  }

  const router = express.Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.get('/openapi.yaml', (_req, res) => {
    res.type('application/yaml').send(specText);
  });
  router.use(jsonBody);
  router.use(createAdminAuth({ pool, verifyOAuthToken }));

  for (const op of operations) {
    // Express has no per-operation method table here, so each route checks its method.
    router.route(op.expressPath).all((req, res, next) => {
      if (req.method !== op.method.toUpperCase()) return next();
      void run(op, req, res);
    });
  }

  router.use((_req, res) => {
    sendError(res, 404, 'not_found', 'Not found');
  });
  return router;
}
