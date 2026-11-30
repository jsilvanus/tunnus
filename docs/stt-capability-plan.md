# Plan: transcription (`stt`) as a Tunnus-discoverable capability

Status: DRAFT, 2026-11-30. Planning only. Companion to `jsilvanus/web-radio-relay` `docs/stt-tunnel-plan.md`: the relay fronts the capability (providers: operator-PC tunnel now, fffleet or Hetzner burst later) and registers it here. This document lists what **Tunnus** needs so that any current or future parish service can find transcription and authenticate to it without knowing who provides it.

## 1. What exists today [V: read in this repo]

- Discovery: `GET /api/v1/discovery` with `type`, `venue`, `capability` filters; self-registration `PUT /api/v1/discovery/services/{id}` by an OIDC client (client id and secret), heartbeat, ownership by `owner_client_id`; table `discovery_services` with a free `auth jsonb`; `SERVICE_TYPES` and `fetchDiscoveryCatalog` in `src/client/discovery.js` (also the `@tunnus/discovery` package).
- Tokens: authorization-code and refresh-token grants only (`grant_types` per client, default `authorization_code`). RS256 tokens verified by apps against `<issuer>/jwks`. Resource indicators are limited to `config.mcp.resourceUrl`; `docs/mcp-centralization-plan.md` already plans `allowed_resources` per client for downstream resources.
- No service-to-service grant: a VPS service cannot obtain a token without a user.

## 2. What Tunnus needs

| #   | Item                                                                                       | Notes                                                                                                                                                                                                                                                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T1  | **`client_credentials` grant** for registered service clients                              | Per-client opt-in in `grant_types`. Token has no user: `sub` = `client_id`, `client_id`, `aud` = the requested resource, `scope`. Lifetime short (about 10 min), no refresh token. Secrets as today (`client_secret_basic`/`post`, `secret_enc`)                                                                                                                                     |
| T2  | **Downstream resources and scopes per client**                                             | Finish the `allowed_resources` work of `mcp-centralization-plan.md` (`getResourceServerInfo` accepts a client's allowed resources, audience set to the indicator) and add `allowed_scopes` per client so a client can only ask for `stt:use`/`stt:read` and only for the resource it is allowed. Resource URI for the capability: the relay's stt base URL, registered once          |
| T3  | **Scopes `stt:use`, `stt:read`** (and `stt:admin` for relay management)                    | Defined in config or client metadata; included in tokens only when the client is allowed. For people: authorization-code with a group (for example `stt-use`) mapped to `stt:use`                                                                                                                                                                                                    |
| T4  | **Service type `stt`** in `SERVICE_TYPES` (both copies) and the OpenAPI/discovery contract | Free-form `auth` object stays; document the shape `{ type: "oidc", resource, scope, grant }` so consumers can mint a token from the catalog entry alone                                                                                                                                                                                                                              |
| T5  | **Liveness semantics**                                                                     | The relay heartbeats while it runs and sets `metadata.state = "unavailable"` when no provider is healthy. Check what the catalog does with stale heartbeats; if it keeps stale entries, add an optional `?state=` filter or a staleness cut-off so `type=stt` does not list a dead service as healthy                                                                                |
| T6  | **Verification and client helper**                                                         | One small helper (in `@tunnus/discovery` or a sibling) for both sides: `discoverService(type)` + `getServiceToken(entry)` (client credentials, cached until shortly before expiry) for consumers, and `verifyAccessToken(token, { issuer, audience, scope })` (JWKS cache, RS256, skew) for resource servers such as the relay. Today every resource server has to write this itself |
| T7  | **Client records**                                                                         | Register `web-radio-relay` as resource owner and one client per consumer (`saarnavideo`, `sissi`, later others) with `client_credentials`, `allowed_resources` = the stt resource, `allowed_scopes` = `stt:use`. Through the admin API/CLI, secrets in the deploy side's sops, nothing in this repo                                                                                  |
| T8  | **Docs and tests**                                                                         | `docs/discovery-api.md` (type `stt`), `docs/deployment.md` (grant type, new client fields), `clients.example.json` example, tests: client-credentials token claims, refused resource/scope, disabled client, expiry, discovery filter by type and state                                                                                                                              |

Security notes: client credentials tokens must never carry user claims or the groups scope; `allowed_resources`/`allowed_scopes` default to empty (a client with only `authorization_code` is unaffected); token introspection and revocation are off by default today, so the short lifetime is the revocation mechanism; rotate a consumer's secret by replacing it in the client record.

## 3. Order

1. T4 and T5 (small, unblock the relay's registration).
2. T1 to T3 together (grant, resources, scopes), with T8's tests.
3. T6 (helper), then T7 (records) when the relay's R3 is ready.

Until T1 to T3 exist the relay accepts its own `stt:use` tokens, so the capability can start before Tunnus changes; the catalog entry and API contract do not change when tokens move to Tunnus.

## 4. Open questions for Juha

1. May Tunnus get the `client_credentials` grant (T1)? It is the one change that touches the token endpoint.
2. Group name for people allowed to use transcription by hand (suggestion: `stt-use`).
3. Should the helper (T6) live in `@tunnus/discovery`, or in a separate package?
