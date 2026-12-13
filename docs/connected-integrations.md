# Connected Integrations (Applications Connected Through an OIDC Client)

## Purpose

This document describes a proposed Tunnus feature for showing users which external services they have connected through an application such as an MCP Gateway.

The goal is to give a user one understandable view in Tunnus of:

- applications the user has authorized directly with Tunnus; and
- external accounts or services the user has connected inside those applications.

This is a design proposal, not a description of an existing API or implemented feature.

## Two separate authorization relationships

There are two distinct relationships:

1. **Tunnus user → client application.** The user signs in to and authorizes the MCP Gateway using Tunnus OIDC/OAuth. Tunnus already owns this relationship and can show/revoke the grant in the user's account page.
2. **Gateway user → external provider account.** When the user first uses a capability backed by (for example) Helmet, the gateway starts Helmet's own OAuth authorization flow. The user signs in to Helmet and chooses the external account. The gateway stores the resulting provider credentials and uses them for subsequent requests.

The second relationship is not automatically a Tunnus grant. Tunnus is not the issuer of Helmet's access or refresh tokens, and should not receive or store those tokens.

The Tunnus identity identifies the person who owns the gateway connection. The provider OAuth identity identifies the external account the gateway is allowed to use. They must not be treated as the same identity.

## What the user should see in Tunnus

The account page could display a hierarchy such as:

```text
Authorized applications
  MCP Gateway
    Connected services
      Helmet — account connected — active
      Publishing — account connected — active
      Fuel Management — authorization required
```

The Helmet entry means that the user has connected a Helmet account through MCP Gateway. It does not mean that Helmet is an OAuth client authorized directly by Tunnus, or that Tunnus issued the Helmet token.

Where the provider permits multiple accounts, the gateway may store more than one connection for the same provider. The Tunnus view should show a safe, human-readable account label or masked identifier, not credentials.

## Ownership and source of truth

- **Tunnus** remains the source of truth for the user's identity, OIDC clients, and grants issued by Tunnus.
- **The gateway** remains the source of truth for external connected-account records, provider OAuth tokens, refresh state, account selection, and provider disconnection.
- Tunnus may keep a limited metadata projection so its account page can show the connections associated with an authorized client.
- Tunnus must never store downstream access tokens, refresh tokens, authorization codes, client secrets, or other provider credentials as part of this feature.

A metadata record could contain:

- Tunnus user subject (sub);
- owning Tunnus client ID (for example, the MCP Gateway client);
- stable integration/provider identifier (for example, helmet);
- a non-sensitive external account label or masked account identifier, if available;
- connection status (for example, active, reauthorization_required, or disconnected);
- timestamps and a gateway-managed connection reference.

Avoid storing unnecessary personal data from the external provider. The gateway should supply only metadata needed for the account display and lifecycle.

## Lifecycle and synchronization

The gateway should notify Tunnus when a user:

- connects an external account;
- disconnects it;
- changes or removes an account;
- needs to reauthorize because a grant expired or was revoked.

Tunnus should authenticate and authorize these reports as coming from the registered client application, and bind every record to the authenticated Tunnus subject and client. A client must not be able to create or modify integration records for an arbitrary user by supplying a subject in the request body.

The account page should make clear that connection management and credential revocation happen in the gateway (or the provider's own account settings). Tunnus can offer a link back to the gateway's connected-account management page. Revoking the user's Tunnus grant for the gateway should also cause the gateway to lose its ability to report or manage that user's connections; the gateway should remove or disable its integration metadata when it processes that revocation.

Failed synchronization must not make Tunnus display an unverified connection as active indefinitely. Use timestamps and a defined stale-state policy, and allow the gateway to reconcile its current connection list.

## Relationship to Tunnus service discovery

This feature is separate from the existing service discovery catalog in docs/discovery-api.md.

- Service discovery describes services and endpoints available to applications.
- Connected integrations describe external accounts a particular Tunnus user has linked inside a particular client application.

The feature is also distinct from direct Tunnus OAuth grants to downstream resource servers, described in docs/mcp-centralization-plan.md. In that model, Tunnus issues the access token for the downstream resource. In the connected-integration model described here, the external provider runs its own OAuth flow and issues its own tokens; those tokens remain with the gateway.

## Security and privacy requirements

- Authenticate gateway-to-Tunnus metadata calls using a registered client credential or another explicitly supported client-authentication mechanism.
- Derive the user subject from a verified user-bound authorization context; never trust a caller-supplied sub on its own.
- Enforce ownership by both Tunnus user and client application on every read, update, and delete.
- Store no external provider tokens or secrets in Tunnus.
- Do not expose sensitive account details in the Tunnus account page; use a display name or masked identifier.
- Treat connection status as informational. The gateway and downstream provider must still enforce authorization at execution time.
- Provide a clear disconnect/revoke path and audit relevant lifecycle changes.

## Suggested implementation direction

1. Define a small client-authenticated API for a registered application to create, update, list, and remove connected-integration metadata for the currently authenticated Tunnus user.
2. Add a "Connected services" section nested under each relevant authorized application on the Tunnus account page.
3. Show provider name, safe account label, status, and last-updated time, with a link to manage the connection in the owning application.
4. Add tests for client ownership, user isolation, stale metadata, revocation, and attempts to spoof another user's subject.
5. Keep the API and UI explicitly metadata-only. Provider OAuth flows and credential storage remain the responsibility of the gateway.
