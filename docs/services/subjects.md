# Subject lookup and user deletion events

Status: **built** (Tunnus 0.15.0, off by default). Code only; deploy is handled outside this repository.

Purpose: services that keep records about a person under a Tunnus subject (the `sub`, which is the user id) need to know whether that subject still exists, and to be told when it is removed. Only the names endpoint (section 1b) returns personal data, and it has its own scope.

## 1. Subject lookup

`POST {issuer}/api/v1/subjects/lookup`

- Auth: `Authorization: Bearer <access token>` from a `client_credentials` grant. The token must have `aud` = the lookup resource (default `{issuer}/api/v1/subjects`, or `SUBJECT_LOOKUP_RESOURCE`) and `scope` containing `subject:lookup`. The client must list the resource in `allowed_resources` and must not be disabled.
- Request body: `{ "subjects": ["<uuid>", ...] }`, 1 to 500 ids, each a UUID.
- Response `200` (`Cache-Control: no-store`):

```json
{
  "results": [
    { "sub": "…uuid…", "status": "active" },
    { "sub": "…uuid…", "status": "disabled" },
    { "sub": "…uuid…", "status": "not_found" }
  ]
}
```

Results come in request order. Only `sub` and `status` are returned: no names, e-mail addresses or groups.

- Errors: `400 invalid_request` (bad or oversized batch), `429 rate_limited` with `Retry-After` (per client, default 60 requests a minute, `SUBJECT_LOOKUP_RATE_PER_MINUTE`), `401 unauthorized` (no, invalid or expired token; unknown or disabled client), `403 forbidden` with `WWW-Authenticate: Bearer error="insufficient_scope"` (token lacks `subject:lookup`).

Client record (deploy work): `grant_types: ["client_credentials"]`, `scope: ["subject:lookup"]`, `allowed_resources: ["<lookup resource>"]`, secret auth.

## 1b. Display names

`POST {issuer}/api/v1/subjects/names`

For a service that shows who made something but must not store names: it keeps the `sub` (or its own id for it) and asks for the name when it shows it.

- Auth, request body, batch size, errors and rate limit are those of the lookup, with the scope `subject:name` instead of `subject:lookup`. `subject:lookup` alone does not give names.
- Response `200` (`Cache-Control: no-store`), in request order. `name` is the display name, or `null` for an unknown id. No e-mail address, status or groups.

```json
{
  "results": [
    { "sub": "…uuid…", "name": "Maija Meikäläinen" },
    { "sub": "…uuid…", "name": null }
  ]
}
```

The service must not write the names to disk; a short cache in memory is fine. To enable: add `subject:name` to the client's `scope`, for example `"scope": "subject:lookup subject:name"`.

## 2. `user.deleted` events

Sent when a user row is deleted: by an admin (`reason: "admin"`) or by the inactivity cleanup (`reason: "inactive"`). Disabling an account is not an event.

Payload (the body, exactly these four keys):

```json
{
  "event": "user.deleted",
  "sub": "…uuid…",
  "deleted_at": "2026-12-14T03:00:00.000Z",
  "reason": "admin"
}
```

Headers on every delivery:

| Header               | Meaning                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------- |
| `Content-Type`       | `application/json`                                                                                             |
| `X-Tunnus-Event`     | `user.deleted`                                                                                                 |
| `X-Tunnus-Delivery`  | outbox id. Identical on every retry; use it to de-duplicate                                                    |
| `X-Tunnus-Signature` | `t=<unix seconds>,v1=<hex>`; `v1` is HMAC-SHA256 over the string `<t>.<raw body>` with the subscription secret |

Verify: parse `t` and `v1`, recompute the HMAC over `t + "." + rawBody`, compare in constant time, and reject a `t` more than 5 minutes from your clock.

Delivery rules:

- An event is queued in the same transaction as the delete, so it exists if and only if the deletion happened. Nothing is queued unless a subscription exists.
- Any 2xx response is success. Redirects are not followed. Timeout 10 s.
- Otherwise retried with backoff: 1, 2, 4 ... minutes, capped at 6 hours, up to 12 attempts. Then the row is parked as `dead` (kept for inspection, not sent again).
- Receivers must accept a delivery more than once.
- Each subscription sees only the events it asked for.

### Enabling (operator)

- Server: `SUBJECT_EVENTS_ENABLED=true` starts the delivery loop (`SUBJECT_EVENTS_INTERVAL_SECONDS`, default 30). Unset or false = nothing is sent. Events queued while disabled are sent once it is enabled.
- Subscription, per receiving service, run on the Tunnus host. Choose the events with `--events`, comma separated (default `user.deleted`):

```sh
tunnus-subjects subscribe --client <client_id> --url https://<service>/hooks/tunnus --events user.deleted,user.disabled,user.enabled
tunnus-subjects list [--json]
tunnus-subjects disable <id>   # or enable <id>
tunnus-subjects rotate-secret <id>
```

`subscribe` and `rotate-secret` print the signing secret once. The secret is stored encrypted with `KEY_ENCRYPTION_SECRET`. The URL must be `https` (plain `http` only for localhost), with no query string or credentials.

### Registering a receiver, step by step

1. Create the receiver's client, which it uses for lookups (section 1), or skip if it only receives events: `tunnus-admin clients put <client_id> --metadata-file <file> --generate-secret`.
2. Pick the events: `tunnus-subjects subscribe --client <client_id> --url <https url> --events <list>`. Copy the printed secret into the receiver's secret store. It is shown once.
3. Check the subscription with `tunnus-subjects list`. Test with a 2xx response before enabling sending.

### kirkonpi-subject-lookup client (lookup consumer on the Pi side)

Client definition for `clients put` (the secret is generated, never written in this repo):

```json
{
  "grant_types": ["client_credentials"],
  "token_endpoint_auth_method": "client_secret_basic",
  "scope": "subject:lookup",
  "allowed_resources": ["<issuer>/api/v1/subjects"]
}
```

`<issuer>` is the Tunnus issuer on the deploy host. The deploy project fills in the real value.

## 3. Privacy notes for the receiving service

- Tunnus keeps no record of a deleted user beyond the audit log entry it already had (`user.deleted` / `user.deleted_inactive` with the target id).
- A service that stores data by `sub` should delete or unlink its own rows on `user.deleted`; the event is the only signal it gets.
- The inactivity policy (`inactive_user_delete_days`) still decides when a user is removed. Services should not keep their own copy of a `sub` longer than the subject exists in Tunnus; the lookup endpoint is for periodic reconciliation.

## Not in this change

- The rate limit is per Tunnus instance (in memory). With several instances the effective limit is higher.
- No admin UI for subscriptions; the CLI is the operator tool.
- No back-fill: subjects deleted before the feature was enabled produce no events.
