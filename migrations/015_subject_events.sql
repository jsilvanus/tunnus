-- Service subscriptions to subject (user) events, and the outbox that delivers them.
-- A subscription is created by an operator (bin/tunnus-subjects.js), never by a person.
-- The signing secret is stored encrypted with KEY_ENCRYPTION_SECRET (purpose 'subject-webhook').

CREATE TABLE IF NOT EXISTS subject_subscriptions (
  id bigserial PRIMARY KEY,
  client_id text NOT NULL,
  url text NOT NULL,
  secret_enc text NOT NULL,
  events text[] NOT NULL DEFAULT ARRAY['user.deleted']::text[],
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One row per (event, subscription). Rows are written in the same transaction as the change they
-- describe, so an event is never lost when the process stops. delivered_at or dead end its life.
CREATE TABLE IF NOT EXISTS subject_event_outbox (
  id bigserial PRIMARY KEY,
  subscription_id bigint NOT NULL REFERENCES subject_subscriptions(id) ON DELETE CASCADE,
  event text NOT NULL,
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  delivered_at timestamptz,
  dead boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS subject_event_outbox_due
  ON subject_event_outbox (next_attempt_at)
  WHERE delivered_at IS NULL AND dead = false;
