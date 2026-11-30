# Plan: notifications (`notify`) as a Tunnus service-token capability

Status: draft, design only (2026-11-30). Nothing is built or deployed. Companion to `docs/stt-capability-plan.md` (the same mechanism, built in 0.13.0) and to the shared notify plan `pi/notify-core-extraction-plan-2026-11-03.md` in the media project's files (`notify-core` library, `pinotify` Pi service, `lcyt-notify` in live-captions-yt as a thin wrapper).

Sources read: this repo (`src/oidc/serviceScopes.js`, `src/clients/validate.js`, `src/client/discovery.js`, `docs/stt-capability-plan.md`, `docs/stt-deploy-handoff.md`) and `packages/plugins/lcyt-notify` in live-captions-yt (main). The `pinotify` and `notify-core` repositories were not available to read (not created or not in this session's scope); what is said about them comes from the extraction plan only.

## 1. Goal

Let any parish app send a notification (email now, SMS now, phone call later) through one place, without holding provider keys or contact details, and without a person signed in. Apps authenticate to `pinotify` with a Tunnus service token; `pinotify` decides who may be told what and how often.

Two products, one design:

- **pinotify** is the parish-wide sender. It owns contacts, consent, provider secrets and the log. It is the resource server for this capability.
- **lcyt-notify** stays LCYT's own per-project sender (LCYT users, LCYT sessions). It does not take Tunnus tokens. It moves to `notify-core` later (library swap, no new auth). If LCYT itself wants to raise a church-level alert, it is a _client_ of pinotify like any other app.

People (admins editing contacts and providers) keep using user sign-in. Service tokens never carry write access to contacts or providers.

## 2. What Tunnus has today and what notify needs

Built in 0.13.0 [V: read in this repo]: `client_credentials` for clients whose `grant_types` is exactly `["client_credentials"]`, per-client `scope` and `allowed_resources`, RS256 JWT of 10 minutes with `aud`, `scope`, `client_id`, no user claims, service scopes never reach a person's token, `SERVICE_TYPES`, `GET /api/v1/discovery?fresh=`, and the helpers `createServiceTokenSource` and `createTokenVerifier`.

Gaps for notify:

1. `SERVICE_SCOPES` is a fixed list that names only `stt:*`. `notify:*` scopes must be added, and the list should become "scopes per capability" so the next capability does not edit the same constant.
2. `SERVICE_TYPES` has no `notify`.
3. A token tells the resource server _who_ the caller is (`client_id`, also `sub`) and _what coarse thing_ it may do (scope). It does not say _which contacts_ the caller may reach. Tunnus does not know contact slugs, so that stays in pinotify (section 4).

No change is needed to the token endpoint, the DB schema, the verifier or the token source.

## 3. Tunnus changes (small, same shape as stt)

| #   | Change                                                                                                                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N1  | Scopes `notify:send` (send to a contact or role), `notify:read` (read the log entries the caller itself produced). Added to the service scope registry; never in a person's token.                                                                |
| N2  | No `notify:admin` for services. Contacts and providers are edited by a signed-in person with the superuser group (suggested group `notify-admin`), not by a token. Revisit only if automation of contact lists is ever wanted.                    |
| N3  | `SERVICE_TYPES.NOTIFY = 'notify'`; discovery docs and `openapi.yaml`; `auth` shape `{ type: 'tunnus-client-credentials', resource, scopes: ['notify:send'] }` as for stt.                                                                         |
| N4  | Refactor `serviceScopes.js` to a registry (`{ stt: [...], notify: [...] }`) with the same exports (`SERVICE_SCOPES` stays the flat list, `isServiceScope` unchanged) so nothing else moves.                                                       |
| N5  | `clients.example.json` entries, `docs/deployment.md` "Service clients" gets a notify paragraph, a handoff doc `docs/notify-deploy-handoff.md` for the deploy project (client records and secrets are deploy work).                                |
| N6  | Tests next to the stt ones: a notify client gets `notify:send` for the notify resource, gets `invalid_scope` for `stt:use`, `invalid_target` for another resource, a person's token never contains `notify:*`. Version bump 0.14.0, no migration. |

Resource URI: the exact base URL of pinotify's API, for example `https://<pinotify host>/api/v1/notify`. Caller and pinotify must use the same string (as for stt). A wrong string fails with `invalid_target`, which is the intended early failure.

## 4. pinotify authorisation (what the token does and does not decide)

Layers, outermost first:

1. **Token valid**: signature (JWKS), `iss`, `aud` = pinotify resource, `exp`, scope contains `notify:send` (`createTokenVerifier`).
2. **Caller policy** (pinotify config, keyed by `client_id`): which recipients the caller may address and at what volume. Stored with the contacts, not in Tunnus:
   - `allowedTargets`: contact slugs or roles (for example `candle-watch`, `ops-oncall`), never free addresses.
   - `channels`: subset of `email`, `sms` (later `call`).
   - `limits`: per-client hourly and daily caps.
   - A client with no policy entry is refused (default deny), even with a valid token. This is the safety net against a client record that is created too widely.
3. **Per-contact limits and consent** (already in `notify-service`): consent per channel, active flag, address present, cooldown for the same text, per-contact hourly (6) and daily (20) caps.
4. **Global cap** for the whole service per hour, so a looping app cannot exhaust the provider budget or spam everyone at once.

Request shape change versus the extraction plan: `POST /api/v1/notify` takes `{ target, channel, text, subject?, trigger }` where `target` is a contact slug or role. Raw email addresses and phone numbers are **not accepted** from callers. pinotify is not an open relay and callers never see or hold personal data.

Never trusted from the body: the sender. The log's `sender` is the token's `client_id`.

## 5. Limits and abuse handling

- Add a per-client limiter to `notify-core` (`createNotifyService` gets an optional `senderKey`; the limiter and cooldown keys become `sender:channel:contact`). Defaults suggested: 30 per client per hour, 100 per day; a global 200 per day; stricter for `sms` (cost) than `email`.
- A repeated identical text from the same client to the same contact inside the cooldown (60 s) answers `cooldown`, not an error, so retry loops are cheap.
- Answers are results, not exceptions, as in `notify-service` (`sent`, `cooldown`, `rate_limited`, `skipped_no_consent`, ...); HTTP 200 with status, 429 only for the per-client and global caps (with `Retry-After`), 401/403 for token and policy failures.
- Revoking a misbehaving app: disable or delete its Tunnus client (token dead within 10 minutes) or remove its pinotify policy (immediate). The second is the fast lever.
- Alert fatigue guard: pinotify may collapse a burst from one client into one message ("N events"); optional, later.

## 6. Discovery entry

pinotify registers itself like other services: `PUT /api/v1/discovery/services/<id>` with its own discovery client (the existing registration pattern, owner = that client), heartbeat, `type: 'notify'`, `capabilities: ['email','sms']`, `auth` as in N3. Consumers use `fetchDiscoveryCatalog({ type: 'notify', freshSeconds: 120 })` and `createServiceTokenSource`; they never hard-code the host. The registration client and the consumer clients are separate records (the registrar has no `notify:send`).

## 7. Consumers and their client records

One client per consumer, one scope, one resource (least privilege). Suggested set, in priority order:

| Client id                    | Wants to tell                                                | Targets (policy)       |
| ---------------------------- | ------------------------------------------------------------ | ---------------------- |
| `pirundown`                  | rule firing (candle check, cue not done)                     | operator roles         |
| `pitimer`                    | scheduled job failed, YouTube timer could not edit broadcast | ops                    |
| `pitube`                     | broadcast or caption failure                                 | ops                    |
| `saarnavideo`                | render or transcription finished or failed                   | the project owner role |
| `piperception` via pigateway | candles lit/unlit, person detected (only if wanted)          | candle-watch           |
| `picontrol`                  | needs a person's attention (system alarm)                    | ops                    |
| `lcyt`                       | stream down, church-level alert                              | ops                    |
| `sipsi`                      | print job failed                                             | ops                    |

Signage (Sissi) and fffleet are not obvious senders; add only when a real use appears.

## 8. Resilience: alerts must not depend on the VPS

Tunnus runs on the church VPS; most senders and pinotify may run on the Pi or the operator PC. A notification system that goes quiet when the VPS or the internet is down is worst exactly when it is needed. Token facts: access tokens live 10 minutes and the token source caches them; JWKS can be cached long; a _new_ token needs Tunnus reachable.

Proposed rules:

- The verifier caches JWKS for hours and keeps using the cached keys when Tunnus is unreachable. Tokens already held keep working until `exp`.
- The token source refreshes early (for example 2 minutes before expiry) so a short Tunnus outage does not cause failures.
- For **LAN-local** callers on the same Pi, pinotify also accepts a per-caller static bearer from its environment (not in git), as the fallback and as the first step before Tunnus is deployed. Remote callers (operator PC, VPS) use Tunnus only.
- Every sender treats `notify` as best effort: queue a few minutes in memory and drop with a local log line; never block the real work (a render, a broadcast) on a notification.

## 9. Privacy and data (church-data-protection)

- Contacts' emails and numbers are personal data and are held only in pinotify (encrypted at rest per the extraction plan). Callers address roles and slugs; responses mask any address.
- Message text from callers should not contain personal data about parishioners. State this in the API doc; pinotify logs the status and a length, not the body, and the log is kept 90 days.
- Consent per channel and date/source stays per contact (as in lcyt-notify). A role with no consenting contact returns `skipped_no_consent`, visibly, so a rule that notifies nobody is noticed.
- Provider secrets stay in pinotify; nothing about them in Tunnus, the discovery catalog or any client.
- Identifiers, hosts and secrets do not go into the public repositories: client secrets in sops on the deploy side (as for stt), contact details only in pinotify's encrypted store.

## 10. Phases

| Phase | Work                                                                                                                             | Where                                                               | Needs                                                                        |
| ----- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| P1    | N1 to N6                                                                                                                         | tunnus (one PR)                                                     | Juha's go                                                                    |
| P2    | `notify-core` gets the sender-aware limits and the secret box/JSON storage already planned                                       | notify-core                                                         | licence decision (extraction plan)                                           |
| P3    | `pinotify` with token verify, caller policy, discovery registration, static-bearer fallback; first caller is its own test button | pinotify                                                            | host decision (Pi or VPS)                                                    |
| P4    | client records and secrets                                                                                                       | deploy project ("Seurakunnan appit") per `notify-deploy-handoff.md` | P1 deployed                                                                  |
| P5    | consumers one by one: `pirundown`, `pitimer`, `pitube`, then the rest, each through `createServiceTokenSource`                   | each app's repo                                                     | each owner's go; sound/PA rules are unaffected (notification only, no audio) |
| P6    | LCYT: `lcyt-notify` imports `notify-core` (separate, already planned); `lcyt` as a pinotify client only if wanted                | live-captions-yt                                                    | LCYT thread                                                                  |

Nothing here is deployed from the media project; P4 and anything on the VPS belong to the deploy project.

## 11. Tests

- Tunnus: as N6, plus the registry refactor keeps every existing stt test green.
- pinotify: token with and without scope, wrong audience, expired token, valid token with no policy (403), target outside the allow-list (403), raw address rejected (400), per-client cap (429 with `Retry-After`), global cap, Tunnus down with cached JWKS, static-bearer caller.
- Contract test shared by the consumers' token source usage against a fake Tunnus (the integration suite here already has a real token endpoint to copy from).
- Nothing is verified against the real Brevo SMS API (the research doc already says so); say so in the docs.

## 12. Open questions for Juha

1. Where does pinotify run: Pi (no inbound port, remote callers need a relay like picontrol's) or the VPS (reachable, but secrets and contacts live on the internet side)? This also decides whether remote callers can reach it at all.
2. Is the static-bearer fallback for LAN-local callers acceptable, or must everything go through Tunnus even when that adds a VPS dependency?
3. Group name for people editing contacts and providers (suggestion: `notify-admin`), and who is in it.
4. Which consumers do you want first? Suggestion: `pirundown` (candle rule) and `pitimer`, then `pitube`, `saarnavideo`.
5. Default caps (30 per client per hour, 100 per day, 200 global per day) fine, or lower for SMS because of cost?
6. Licence and visibility of `notify-core` (carried over from the extraction plan; it blocks P2).
7. Phone calls later: same scope `notify:send` with `channel: call`, or a separate `notify:call` scope so calls can be granted more narrowly? Suggestion: separate scope, because a call is more intrusive.
