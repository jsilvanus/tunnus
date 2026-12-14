# Subject lookup and user.deleted: deploy note

Code is in Tunnus 0.15.0. This repository does not deploy it. The Tunnus deployment belongs to the project that runs the VPS apps.

Steps for the deploying side:

1. Migrate: `migrations/015_subject_events.sql` runs at start-up (no manual step).
2. Environment, all optional: `SUBJECT_EVENTS_ENABLED` (default false), `SUBJECT_EVENTS_INTERVAL_SECONDS` (default 30), `SUBJECT_LOOKUP_RESOURCE` (default `<issuer>/api/v1/subjects`).
3. Per consuming service, create the client as a service client (see `docs/services/subjects.md`, section 1), with `subject:lookup` and the lookup resource.
4. Per receiving service, run `tunnus-subjects subscribe` on the Tunnus host, and give the printed secret to the receiver through its own secret store.
5. Turn `SUBJECT_EVENTS_ENABLED=true` only after the receiver answers 2xx to a test event. The outbox is safe to leave on: events wait until enabled.

Rollback: unset `SUBJECT_EVENTS_ENABLED` (sending stops). Subscriptions and the outbox can stay. Nothing in the account-deletion path depends on delivery.
