-- Recovery links (docs/invitations-plan.md, migration 033). A leader gives a link to a person who
-- has lost their passkey device, and using it replaces that person's passkeys (src/recovery.js).
-- Only the HMAC of the link token is kept. Idempotent, and safe on a database that has data.

CREATE TABLE IF NOT EXISTS recovery_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- NULL once the leader is deleted: the link is then invalid (src/recovery.js).
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS recovery_links_user_idx ON recovery_links (user_id);

-- Account sessions are sealed cookies that stay valid for an hour. Recovery sets this to the time
-- it happened; a cookie issued before it is refused (src/web/account.js, sessionAccount).
ALTER TABLE users ADD COLUMN IF NOT EXISTS sessions_valid_from timestamptz;
