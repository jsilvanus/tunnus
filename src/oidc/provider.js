import Provider, { errors as oidcErrors, interactionPolicy } from 'oidc-provider';
import { createRequire } from 'node:module';
import { createAdapterClass } from './adapter.js';
import { createFindAccount, isAnonymousAccountId, loadUser } from '../accounts.js';
import { clientAcceptsAgents, isHttpUrl, requestedResources } from './agentAccess.js';
import { continueAsRefusal, identityChoiceOffered } from '../continueAs.js';
import { errorFields, logger } from '../logger.js';
import { accountIdOf, touchLastLogin } from './loginActivity.js';
import { pickLocale } from '../i18n.js';
import { alwaysGroupsOf, scopeWithGroups } from './alwaysGroups.js';
import {
  configureServiceScopes,
  serviceScopeList,
  isInServiceFamily,
  isServiceOnlyClient,
  isServiceScope,
  serviceScopesOf,
  splitScope,
} from './serviceScopes.js';
import { logoutDonePage, logoutPage, oidcErrorPage } from '../web/pages.js';
import {
  EXTRA_CLIENT_METADATA_PROPERTIES,
  OPERATOR_CLIENT_METADATA_PROPERTIES,
  PROVIDER_CLIENT_AUTH_METHODS,
  normalizeClientForProvider,
} from '../clients/validate.js';

const cjsRequire = createRequire(import.meta.url);
function getDraftAck() {
  try {
    const f = cjsRequire('oidc-provider/lib/helpers/features.js');
    return f.EXPERIMENTS?.get('clientIdMetadataDocument')?.version || 'draft-02';
  } catch {
    return 'draft-02';
  }
}

export { EXTRA_CLIENT_METADATA_PROPERTIES };

/**
 * Restrict operator-only client metadata: these keys are set by the operator, not by the client,
 * so a client whose client_id is a metadata document URL may not supply them.
 * Registered client ids never look like URLs (CLIENT_ID_PATTERN), so they are unaffected.
 * @param {unknown} _ctx
 * @param {string} key
 * @param {unknown} value
 * @param {Record<string, any>} metadata
 */
export function restrictOperatorMetadata(_ctx, key, value, metadata) {
  if (!OPERATOR_CLIENT_METADATA_PROPERTIES.includes(key) || value === undefined) return;
  if (isHttpUrl(metadata?.client_id)) {
    throw new oidcErrors.InvalidClientMetadata(`Restrict operator-only client metadata: ${key}`);
  }
}

export { isHttpUrl };

/** Longest lifetime (exp - now) a registered client's private_key_jwt assertion may have. */
export const CLIENT_ASSERTION_MAX_SECONDS = 300;
/** oidc-provider's clock tolerance for JWT checks (its own default, set explicitly here). */
export const CLIENT_ASSERTION_CLOCK_TOLERANCE_SECONDS = 15;

/**
 * Config hook for private_key_jwt assertions (runs after the library's own checks). A registered
 * client (client_id not an http(s) URL) must sign an assertion that expires within 5 minutes plus
 * the clock tolerance, so a leaked assertion is short-lived. Metadata-document clients are unchanged.
 * @param {unknown} _ctx
 * @param {Record<string, any>} claims
 * @param {unknown} _header
 * @param {{ clientId?: string }} client
 */
export async function assertClientAssertionClaims(_ctx, claims, _header, client) {
  if (isHttpUrl(client?.clientId)) return;
  const limit =
    Math.floor(Date.now() / 1000) +
    CLIENT_ASSERTION_MAX_SECONDS +
    CLIENT_ASSERTION_CLOCK_TOLERANCE_SECONDS;
  if (typeof claims?.exp === 'number' && claims.exp > limit) {
    throw new oidcErrors.InvalidClientAuth('client assertion exp is too far in the future');
  }
}

/**
 * @param {any} client
 * @param {Record<string, any>[]} clients
 * @returns {string[]}
 */
function clientAllowedResourcesOf(client, clients) {
  const id = client?.clientId || client?.client_id;
  const rawClient = id ? clients?.find((/** @type {any} */ cl) => cl.client_id === id) : undefined;
  const list = client?.allowed_resources || rawClient?.allowed_resources;
  return Array.isArray(list) ? list.filter((r) => typeof r === 'string' && r.length > 0) : [];
}

/**
 * True when a first-party client may not use Tunnus's own admin MCP address. Such a client reaches
 * that address only when it lists it exactly in allowed_resources: a shared origin or redirect
 * origin is not enough. Other clients and other addresses are not affected.
 * @param {any} client
 * @param {Record<string, any>[]} clients
 * @param {string | undefined} resourceUrl config.mcp.resourceUrl
 * @param {string} resourceIndicator
 * @returns {boolean}
 */
function refusesUnlistedAdminMcp(client, clients, resourceUrl, resourceIndicator) {
  if (!resourceUrl || resourceIndicator !== resourceUrl) return false;
  const id = client?.clientId || client?.client_id;
  const rawClient = id ? clients?.find((/** @type {any} */ cl) => cl.client_id === id) : undefined;
  const firstParty = Boolean(client?.first_party || rawClient?.first_party);
  return firstParty && !clientAllowedResourcesOf(client, clients).includes(resourceUrl);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isAbsoluteResourceUri(value) {
  return typeof value === 'string' && Boolean(URL.parse(value)?.href) && !value.includes('#');
}

/**
 * Default RFC 8707 resource URI for a client that configures `allowed_resources`,
 * used when `/auth` or `/token` omits `resource` (e.g. third-party OAuth integrations like Canva).
 * @param {any} client
 * @param {Record<string, any>[]} clients
 * @param {string} issuer
 * @returns {string | undefined}
 */
export function defaultResourceUriFor(client, clients, issuer) {
  const allowed = clientAllowedResourcesOf(client, clients);
  if (allowed.length === 0) return undefined;
  const firstUri = allowed.find(isAbsoluteResourceUri);
  if (firstUri) return firstUri;
  const id = client?.clientId || client?.client_id || 'client';
  return `${String(issuer).replace(/\/+$/, '')}/resource/${encodeURIComponent(String(id))}`;
}

/** Lifetime in seconds of a client credentials access token (consumers cache it until close to this). */
export const SERVICE_TOKEN_TTL = 600;

/**
 * Create the getResourceServerInfo resolver for RFC 8707 / RFC 9728 resource indicators.
 * A refused resource throws invalid_target: oidc-provider turns that into an error response to
 * the client (a redirect at /auth, a 400 at the token endpoint). Returning nothing makes the
 * library fail with a server error instead.
 * @param {{ config: import('../config.js').Config, clients: Record<string, any>[] }} deps
 */
export function createResourceServerInfoResolver({ config, clients }) {
  return (
    /** @type {any} */ ctx,
    /** @type {string} */ resourceIndicator,
    /** @type {any} */ client,
  ) => {
    const c = client || ctx?.oidc?.client;

    // Client credentials: a service client gets a token only for a resource it lists, and only
    // the service scopes it lists. Nothing else (no MCP resource, no origin matching) applies.
    if (ctx?.oidc?.params?.grant_type === 'client_credentials') {
      const grantTypes = c?.grantTypes ?? c?.grant_types;
      const listed = clientAllowedResourcesOf(c, clients);
      const scopes = serviceScopesOf(c);
      if (
        !isServiceOnlyClient({ grant_types: grantTypes }) ||
        !listed.includes(resourceIndicator) ||
        scopes.length === 0
      ) {
        throw new oidcErrors.InvalidTarget('resource not allowed for this client');
      }
      return /** @type {import('oidc-provider').ResourceServer} */ ({
        scope: scopes.join(' '),
        audience: resourceIndicator,
        accessTokenTTL: SERVICE_TOKEN_TTL,
        accessTokenFormat: 'jwt',
        jwt: { sign: { alg: 'RS256' } },
      });
    }

    // First: a first-party client that does not list the admin MCP address is refused here, before
    // the origin and prefix branches below, which would allow it by a shared origin.
    if (refusesUnlistedAdminMcp(c, clients, config.mcp?.resourceUrl, resourceIndicator)) {
      throw new oidcErrors.InvalidTarget('resource not allowed for this client');
    }

    const rawClient = clients?.find((cl) => cl.client_id === (c?.clientId || c?.client_id));
    const clientAllowedResources = c?.allowed_resources || rawClient?.allowed_resources;
    const isFirstParty = Boolean(c?.first_party || rawClient?.first_party);

    let isAllowed = false;
    const mcpResourceUrls = new Set([
      ...(Array.isArray(config.mcp?.resourceUrls) ? config.mcp.resourceUrls : []),
      ...(config.mcp?.resourceUrl ? [config.mcp.resourceUrl] : []),
    ]);
    if (mcpResourceUrls.has(resourceIndicator)) {
      isAllowed = true;
    } else if (
      Array.isArray(clientAllowedResources) &&
      clientAllowedResources.includes(resourceIndicator)
    ) {
      isAllowed = true;
    } else if (
      Array.isArray(clientAllowedResources) &&
      clientAllowedResources.length > 0 &&
      resourceIndicator === defaultResourceUriFor(c, clients, config.issuer)
    ) {
      isAllowed = true;
    } else if (isFirstParty) {
      if (
        Array.isArray(config.allowedResourceOrigins) &&
        config.allowedResourceOrigins.some(
          (origin) => origin && resourceIndicator.startsWith(origin),
        )
      ) {
        isAllowed = true;
      } else if (
        Array.isArray(clientAllowedResources) &&
        clientAllowedResources.some((res) => res && resourceIndicator.startsWith(res))
      ) {
        isAllowed = true;
      } else if (clients) {
        for (const otherClient of clients) {
          if (
            Array.isArray(otherClient.allowed_resources) &&
            otherClient.allowed_resources.includes(resourceIndicator)
          ) {
            isAllowed = true;
            break;
          }
          if (Array.isArray(otherClient.redirect_uris)) {
            for (const uri of otherClient.redirect_uris) {
              try {
                const origin = new URL(uri).origin;
                if (origin && resourceIndicator.startsWith(origin)) {
                  isAllowed = true;
                  break;
                }
              } catch {
                // ignore invalid url
              }
            }
            if (isAllowed) break;
          }
        }
      }
    }

    if (!isAllowed) throw new oidcErrors.InvalidTarget('resource not allowed for this client');

    return /** @type {import('oidc-provider').ResourceServer} */ ({
      scope: ctx?.oidc ? 'openid offline_access email profile phone groups mcp' : 'mcp',
      audience: resourceIndicator,
      accessTokenTTL: 3600,
      accessTokenFormat: 'jwt',
      jwt: { sign: { alg: 'RS256' } },
    });
  };
}

/**
 * Build the CIMD `allowFetch` predicate from `config.mcp`.
 * Blocks loopback hosts by default unless `cimdAllowLoopback` is true or the host is in `cimdAllowedHosts`.
 * When `cimdAllowedHosts` is non-empty, only listed hosts (plus loopback if `cimdAllowLoopback`) are allowed.
 * @param {{ cimdAllowLoopback?: boolean, cimdAllowedHosts?: string[] } | undefined} mcpConfig
 */
export function createCimdAllowFetch(mcpConfig) {
  const allowLoopback = Boolean(mcpConfig?.cimdAllowLoopback);
  const allowedHosts = new Set(
    (Array.isArray(mcpConfig?.cimdAllowedHosts) ? mcpConfig.cimdAllowedHosts : []).map((h) =>
      h.toLowerCase(),
    ),
  );
  return async (/** @type {any} */ _ctx, /** @type {string} */ clientId) => {
    let host;
    try {
      host = new URL(clientId).hostname.toLowerCase();
    } catch {
      return false;
    }
    const isLoopback =
      host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
    if (isLoopback) {
      return allowLoopback || allowedHosts.has(host);
    }
    if (allowedHosts.size > 0) {
      return allowedHosts.has(host);
    }
    return true;
  };
}

/** Non-privileged scopes permitted when a caller chooses "Continue anonymous". */
const ANONYMOUS_ALLOWED_SCOPES = new Set(['openid', 'mcp', 'offline_access']);

/**
 * @param {unknown} scope
 * @returns {string}
 */
function filterAnonymousScopes(scope) {
  return splitScope(typeof scope === 'string' ? scope : '')
    .filter((sc) => ANONYMOUS_ALLOWED_SCOPES.has(sc))
    .join(' ');
}

/**
 * Called before the provider creates an interaction (interactions.url). An agent continuation has
 * already been chosen by the owner, and a prompt now would show the owner a page for the throwaway
 * agent session. So such a request ends with access_denied instead, and never asks again.
 * @param {any} ctx
 */
export function refuseNewInteraction(ctx) {
  if (ctx?.oidc?.result?.agent) {
    throw new oidcErrors.AccessDenied(undefined, 'the agent sign-in cannot be completed');
  }
}

/**
 * Build the oidc-provider instance.
 * @param {{ config: import('../config.js').Config, pool: import('pg').Pool, clients: Record<string, any>[], jwks: { keys: any[] } }} deps
 */
export function createProvider({ config, pool, clients, jwks }) {
  // Same registry the client validation uses (server.js also sets it before the clients load).
  configureServiceScopes(config.serviceScopes);
  const alwaysGroups = alwaysGroupsOf(clients);
  const day = 24 * 60 * 60;
  /** @param {any} ctx */
  const pageCtx = (ctx) => ({ config, locale: pickLocale(ctx.req, config.defaultLocale) });

  const policy = interactionPolicy.base();
  // With an existing session, ask the user to confirm the account unless the client passed prompt=none.
  policy.get('login')?.checks.add(
    new interactionPolicy.Check('continue_as', 'Confirm the signed-in account', (ctx) => {
      const oidc = /** @type {any} */ (ctx.oidc);
      if (
        !oidc.session?.accountId ||
        isAnonymousAccountId(oidc.session.accountId) ||
        oidc.result?.login ||
        oidc.result?.anonymous ||
        oidc.result?.agent
      )
        return interactionPolicy.Check.NO_NEED_TO_PROMPT;
      if (
        String(oidc.params?.prompt ?? '')
          .split(' ')
          .includes('none')
      )
        return interactionPolicy.Check.NO_NEED_TO_PROMPT;
      return interactionPolicy.Check.REQUEST_PROMPT;
    }),
    0,
  );

  // An agent session at a client that does not accept agents. Added after continue_as at index 0,
  // so this check comes first: prompt=none then gets access_denied, not interaction_required.
  // The interaction page then shows a refusal (see interactions.js, reason agent_client_refused).
  policy.get('login')?.checks.add(
    new interactionPolicy.Check(
      'agent_client_refused',
      'This application does not accept agent accounts',
      'access_denied',
      async (ctx) => {
        const oidc = /** @type {any} */ (ctx.oidc);
        const accountId = oidc.session?.accountId;
        if (!accountId || isAnonymousAccountId(accountId))
          return interactionPolicy.Check.NO_NEED_TO_PROMPT;
        const user = await loadUser(pool, String(accountId));
        if (user?.account_type !== 'agent') return interactionPolicy.Check.NO_NEED_TO_PROMPT;
        const accepts = clientAcceptsAgents({
          client: oidc.client,
          resources: requestedResources({ params: oidc.params }),
          agents: config.agents,
        });
        return accepts
          ? interactionPolicy.Check.NO_NEED_TO_PROMPT
          : interactionPolicy.Check.REQUEST_PROMPT;
      },
    ),
    0,
  );

  // The identity step (docs/agent-accounts-plan.md, "Sign-in 2"): after a fresh sign-in, or after
  // "Continue as", the person chooses their own rights or one of their agents. It sits between
  // login and consent, so every kind of sign-in gets it, not only a request for `mcp`. The answer
  // is `identity.self` (merged with the login) or `agent` (see interactions.js).
  const identityPrompt = new interactionPolicy.Prompt({ name: 'identity', requestable: false });
  identityPrompt.checks.add(
    new interactionPolicy.Check(
      'identity_choice',
      'Choose whose rights the application gets',
      async (ctx) => {
        const oidc = /** @type {any} */ (ctx.oidc);
        const accountId = oidc.session?.accountId;
        if (!accountId || isAnonymousAccountId(accountId))
          return interactionPolicy.Check.NO_NEED_TO_PROMPT;
        if (
          String(oidc.params?.prompt ?? '')
            .split(' ')
            .includes('none')
        )
          return interactionPolicy.Check.NO_NEED_TO_PROMPT;
        // An agent's answer, or an answer that names another account, never counts for this one.
        if (oidc.result?.agent) return interactionPolicy.Check.NO_NEED_TO_PROMPT;
        if (oidc.result?.identity?.self === accountId)
          return interactionPolicy.Check.NO_NEED_TO_PROMPT;
        const offered = await identityChoiceOffered(pool, {
          config,
          client: oidc.client,
          params: oidc.params,
          accountId: String(accountId),
          loginTs: oidc.session?.loginTs,
        });
        return offered
          ? interactionPolicy.Check.REQUEST_PROMPT
          : interactionPolicy.Check.NO_NEED_TO_PROMPT;
      },
    ),
  );
  policy.add(identityPrompt, 1);

  const mcpOauth = Boolean(config.mcp?.oauthEnabled);
  const scopes = [
    'openid',
    'offline_access',
    'email',
    'profile',
    'phone',
    'groups',
    ...serviceScopeList(),
  ];
  if (mcpOauth) scopes.push('mcp');

  const findAccount = createFindAccount(pool, config.issuer, {
    agentsEnabled: config.agents?.enabled === true,
    agentResourceUrls: config.agents?.resourceUrls ?? [],
    agentBlockedResourceUrls: config.agents?.blockedResourceUrls ?? [],
  });

  const provider = new Provider(config.issuer, {
    adapter: createAdapterClass(pool),
    clients: clients.map(normalizeClientForProvider),
    // client_secret_jwt is deliberately absent: Tunnus never allowed it for registered clients.
    clientAuthMethods: [...PROVIDER_CLIENT_AUTH_METHODS],
    clockTolerance: CLIENT_ASSERTION_CLOCK_TOLERANCE_SECONDS,
    assertJwtClientAuthClaimsAndHeader: assertClientAssertionClaims,
    extraClientMetadata: {
      properties: EXTRA_CLIENT_METADATA_PROPERTIES,
      validator: restrictOperatorMetadata,
    },
    jwks,
    cookies: { keys: config.cookieSecrets },
    findAccount,
    claims: {
      // account_type and agent_owner are only set for agents (see agentClaims in accounts.js).
      openid: ['sub', 'account_type', 'agent_owner'],
      email: ['email', 'email_verified'],
      profile: ['name', 'picture', 'title'],
      phone: ['phone_number', 'phone_number_verified'],
      groups: ['groups'],
    },
    scopes,
    conformIdTokenClaims: false,
    pkce: { required: () => true },
    ttl: {
      AuthorizationCode: 60,
      AccessToken: 3600,
      IdToken: 3600,
      RefreshToken: 30 * day,
      Interaction: 600,
      Session: config.sessionTtlDays * day,
      Grant: 30 * day,
      ClientCredentials: SERVICE_TOKEN_TTL,
    },
    issueRefreshToken: async (_ctx, client, source) => {
      if (!client.grantTypeAllowed('refresh_token')) return false;
      return (
        source.scopes.has('offline_access') ||
        source.scopes.has('mcp') ||
        Boolean(client.clientIdMetadataDocument)
      );
    },
    expiresWithSession: async (ctx, source) => {
      // An agent's sign-in has no stored session (the throwaway one), so its code is not bound to one.
      if (ctx?.oidc?.result?.agent) return false;
      if (source.scopes.has('mcp')) return false;
      return !source.scopes.has('offline_access');
    },
    rotateRefreshToken: false,
    interactions: {
      policy,
      url: (ctx, interaction) => {
        refuseNewInteraction(ctx);
        return `${config.basePath}/interaction/${interaction.uid}`;
      },
    },
    renderError: async (ctx, out) => {
      ctx.set(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; frame-ancestors 'none'",
      );
      ctx.type = 'html';
      ctx.body = oidcErrorPage(pageCtx(ctx), out);
    },
    features: {
      devInteractions: { enabled: false },
      // Branded pages in place of the library's English pages, which load a web font and so do not
      // render under the CSP. Both use the same form contract (xsrf field, logout=yes).
      rpInitiatedLogout: {
        enabled: true,
        logoutSource: async (/** @type {any} */ ctx, /** @type {string} */ form) => {
          ctx.type = 'html';
          ctx.body = logoutPage(pageCtx(ctx), form);
        },
        postLogoutSuccessSource: async (/** @type {any} */ ctx) => {
          ctx.type = 'html';
          ctx.body = logoutDonePage(pageCtx(ctx));
        },
      },
      // Clients may revoke their own access and refresh tokens (RFC 7009).
      revocation: { enabled: true },
      // Service clients (client_credentials grant) only; see serviceScopes.js and validate.js.
      clientCredentials: { enabled: true },
      backchannelLogout: { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: async (_ctx, client, oneOf) => {
          if (Array.isArray(oneOf)) {
            return oneOf.find(isAbsoluteResourceUri) ?? oneOf[0];
          }
          return defaultResourceUriFor(client, clients, config.issuer);
        },
        useGrantedResource: async (_ctx, model) => Boolean(model?.resource),
        getResourceServerInfo: createResourceServerInfoResolver({ config, clients }),
      },
      ...(mcpOauth
        ? {
            clientIdMetadataDocument: {
              enabled: true,
              ack: getDraftAck(),
              allowFetch: createCimdAllowFetch(config.mcp),
            },
          }
        : {}),
    },
    formats: {
      customizers: {
        jwt: async (ctx, token, structuredToken) => {
          const explicitResource = ctx?.oidc?.params?.resource;
          const allowed = clientAllowedResourcesOf(
            token.client ?? { client_id: token.clientId },
            clients,
          );
          if (!explicitResource && allowed.length > 0) {
            structuredToken.payload.aud = allowed.length === 1 ? allowed[0] : [...allowed];
          }
          const accountId = 'accountId' in token ? token.accountId : undefined;
          if (accountId && isAnonymousAccountId(String(accountId))) {
            structuredToken.payload.anonymous = true;
            structuredToken.payload.amr = ['anonymous'];
            delete structuredToken.payload.email;
            delete structuredToken.payload.email_verified;
            delete structuredToken.payload.name;
            delete structuredToken.payload.picture;
            delete structuredToken.payload.title;
            delete structuredToken.payload.phone_number;
            delete structuredToken.payload.phone_number_verified;
            delete structuredToken.payload.groups;
            return;
          }
          if (accountId) {
            // The token is the source: its stored resource decides for an agent (see createFindAccount).
            const account =
              ctx?.oidc?.entities?.Account || (await findAccount(ctx, String(accountId), token));
            const claims = account
              ? await account.claims('access_token', token.scope ?? '', {}, [])
              : null;
            if (claims) {
              const scopeSet = new Set(
                String(token.scope ?? '')
                  .split(' ')
                  .filter(Boolean),
              );
              if (
                (scopeSet.has('groups') || alwaysGroups.has(token.clientId)) &&
                Array.isArray(claims.groups)
              ) {
                structuredToken.payload.groups = claims.groups;
              }
              if (claims.account_type) {
                structuredToken.payload.account_type = claims.account_type;
                structuredToken.payload.agent_owner = claims.agent_owner;
              }
              if (scopeSet.has('profile') && claims.name) {
                structuredToken.payload.name = claims.name;
              }
              if (scopeSet.has('profile') && claims.picture) {
                structuredToken.payload.picture = claims.picture;
              }
              if (scopeSet.has('profile') && claims.title) {
                structuredToken.payload.title = claims.title;
              }
              if (scopeSet.has('email') && claims.email) {
                structuredToken.payload.email = claims.email;
                structuredToken.payload.email_verified = Boolean(claims.email_verified);
              }
              if (scopeSet.has('phone') && claims.phone_number) {
                structuredToken.payload.phone_number = claims.phone_number;
                structuredToken.payload.phone_number_verified = Boolean(
                  claims.phone_number_verified,
                );
              }
            }
          }
        },
      },
    },
    // First-party clients skip the consent screen.
    loadExistingGrant: async (ctx) => {
      const oidc = /** @type {any} */ (ctx.oidc);
      const client = oidc.client;
      // The resources this request was accepted for, without the admin MCP for a first-party client
      // that does not list it (the resolver refuses it already; this keeps a grant from having it).
      const grantableIndicators = () =>
        Object.keys(oidc.resourceServers ?? {}).filter(
          (indicator) =>
            !refusesUnlistedAdminMcp(client, clients, config.mcp?.resourceUrl, indicator),
        );
      if (isAnonymousAccountId(oidc.session?.accountId)) {
        const scope = filterAnonymousScopes(oidc.params.scope ?? '');
        oidc.params.scope = scope;
        const grant = new oidc.provider.Grant({
          clientId: client.clientId,
          accountId: oidc.session.accountId,
        });
        if (scope) {
          grant.addOIDCScope(scope);
          for (const indicator of grantableIndicators()) {
            grant.addResourceScope(indicator, scope);
          }
        }
        await grant.save();
        return grant;
      }
      // The owner chose this agent in this browser (docs/agent-accounts-plan.md, phase 5). The grant
      // is the agent's own, built the way the first-party branch builds one. The owner's grant is
      // never loaded here: it belongs to the owner's session, which this request does not use.
      const agentChoice = oidc.result?.agent;
      if (
        agentChoice?.consented === true &&
        typeof agentChoice.accountId === 'string' &&
        oidc.session?.accountId === agentChoice.accountId
      ) {
        const scope = oidc.params.scope ?? '';
        const grant = new oidc.provider.Grant({
          clientId: client.clientId,
          accountId: agentChoice.accountId,
        });
        grant.addOIDCScope(scope);
        for (const indicator of grantableIndicators()) {
          grant.addResourceScope(indicator, scope);
        }
        // Only a first-party client gets every resource it lists. Any other client gets only the
        // resources of this request, because the owner's consent covered only those.
        if (client.first_party) {
          for (const res of clientAllowedResourcesOf(client, clients)) {
            grant.addResourceScope(res, scope);
          }
        }
        await grant.save();
        return grant;
      }
      const grantId = oidc.result?.consent?.grantId || oidc.session.grantIdFor(client.clientId);
      if (grantId) {
        const grant = await oidc.provider.Grant.find(grantId);
        // A first-party client was granted its scopes at the first sign-in. A scope it asks for
        // later is added to that grant, so the consent screen is not shown for it.
        if (grant && client.first_party && oidc.params.scope) {
          grant.addOIDCScope(oidc.params.scope);
          for (const indicator of grantableIndicators()) {
            grant.addResourceScope(indicator, oidc.params.scope);
          }
          for (const res of clientAllowedResourcesOf(client, clients)) {
            grant.addResourceScope(res, oidc.params.scope);
          }
          await grant.save();
        }
        return grant;
      }
      if (!client.first_party) return undefined;
      const grant = new oidc.provider.Grant({
        clientId: client.clientId,
        accountId: oidc.session.accountId,
      });
      grant.addOIDCScope(oidc.params.scope ?? '');
      for (const indicator of grantableIndicators()) {
        grant.addResourceScope(indicator, oidc.params.scope ?? '');
      }
      for (const res of clientAllowedResourcesOf(client, clients)) {
        grant.addResourceScope(res, oidc.params.scope ?? '');
      }
      await grant.save();
      return grant;
    },
  });

  // Clients flagged always_include_groups receive the groups claim without asking for the scope.
  // Only GET /auth reaches the authorization endpoint: POST /auth is off (enableHttpPostMethods is
  // not set), and pushed requests and request objects are off too. If any of them is enabled, the
  // scope has to be rewritten there as well (see scopeWithGroups).
  provider.use(async (ctx, next) => {
    if (ctx.oidc?.route === undefined && ctx.path.endsWith('/auth') && ctx.method === 'GET') {
      const params = new URLSearchParams(ctx.querystring);
      // Service scopes belong to the client credentials grant only; never to a person's sign-in.
      const asked = splitScope(params.get('scope') ?? '');
      let changed = false;
      if (asked.some((sc) => isServiceScope(sc) || isInServiceFamily(sc))) {
        params.set(
          'scope',
          asked.filter((sc) => !isServiceScope(sc) && !isInServiceFamily(sc)).join(' '),
        );
        changed = true;
      }
      const scope = scopeWithGroups(
        params.get('scope') ?? undefined,
        params.get('client_id') ?? undefined,
        alwaysGroups,
      );
      if (scope !== undefined) {
        params.set('scope', scope);
        changed = true;
      }
      if (changed) ctx.querystring = params.toString();
    }
    await next();
  });

  // Activity without an interactive sign-in (silent authorization, refresh tokens) counts too.
  const recordActivity = (/** @type {any} */ ctx) => {
    const accountId = accountIdOf(ctx);
    if (accountId)
      touchLastLogin(pool, accountId).catch((err) =>
        logger.error({ err: errorFields(err) }, 'last login update failed'),
      );
  };
  provider.on('authorization.success', recordActivity);
  provider.on('grant.success', recordActivity);

  if (config.trustProxy) provider.proxy = true;

  /**
   * The resume of an agent choice (docs/agent-accounts-plan.md, phase 5). The owner's session is not
   * used: the agent gets a throwaway session for this one authorization, as anonymous sign-in does.
   * Before that, the owner's choice is checked again from the database, because the resume may come
   * later. A failed check replaces the interaction's result with access_denied, and the session
   * returned has no account, so nothing can finish as the owner or as the agent.
   * @param {any} interaction
   * @returns {Promise<any>}
   */
  const agentResumeSession = async (interaction) => {
    const session = /** @type {any} */ (new provider.Session());
    session.destroyed = true;
    const ownerUid = interaction.session?.uid;
    const ownerAccountId = interaction.session?.accountId;
    // The same uid on both paths, so resume reaches the access_denied result, not a mismatch.
    if (typeof ownerUid === 'string' && ownerUid) session.uid = ownerUid;
    const agentId = interaction.result.agent.accountId;
    const stored =
      typeof ownerUid === 'string' && ownerUid
        ? await provider.Session.findByUid(ownerUid)
        : undefined;
    const client = interaction.params?.client_id
      ? await provider.Client.find(String(interaction.params.client_id))
      : undefined;
    const refusal =
      stored && typeof ownerAccountId === 'string' && stored.accountId === ownerAccountId
        ? await continueAsRefusal(pool, {
            agents: config.agents,
            client,
            params: interaction.params,
            ownerId: stored.accountId,
            loginTs: stored.loginTs,
            agentId: String(agentId),
          })
        : 'owner_session';
    if (refusal || interaction.result.agent.consented !== true) {
      interaction.result = {
        error: 'access_denied',
        error_description: 'The agent sign-in cannot be completed',
      };
      await interaction.save(Math.max(1, interaction.exp - Math.floor(Date.now() / 1000)));
      return session;
    }
    session.accountId = String(agentId);
    session.loginTs = /** @type {any} */ (stored).loginTs;
    return session;
  };

  const origSessionGet = provider.Session.get.bind(provider.Session);
  provider.Session.get = async (ctx) => {
    const uid = ctx?.params?.uid ?? ctx?.oidc?.params?.uid;
    if (ctx?.oidc?.route === 'resume' && typeof uid === 'string' && uid) {
      const interaction = /** @type {any} */ (await provider.Interaction.find(uid));
      const anonId = interaction?.result?.anonymous?.accountId;
      if (
        typeof anonId === 'string' &&
        isAnonymousAccountId(anonId) &&
        interaction?.params?.client_id
      ) {
        const client = await provider.Client.find(interaction.params.client_id);
        if (client?.allow_anonymous) {
          const session = new provider.Session();
          session.accountId = anonId;
          if (interaction.session?.uid) session.uid = interaction.session.uid;
          /** @type {any} */ (session).destroyed = true;
          return session;
        }
      }
      if (typeof interaction?.result?.agent?.accountId === 'string') {
        return agentResumeSession(interaction);
      }
    }
    return origSessionGet(ctx);
  };

  const origFindClient = provider.Client.find.bind(provider.Client);
  provider.Client.find = async (id) => {
    const client = await origFindClient(id);
    if (client?.disabled) return undefined;
    return client;
  };

  return provider;
}
