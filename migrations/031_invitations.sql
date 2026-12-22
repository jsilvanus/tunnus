-- Invitations (docs/invitations-plan.md, migration 031). A leader makes a link that gives chosen
-- groups to a person who is not staff. Only the HMAC of the link token is kept (src/invitations.js),
-- never the token. Idempotent, and safe on a database that already has data.

-- Set by an administrator: a group may be given through an invitation only when it is marked here
-- (and its closure is safe, see src/inviteRules.js).
ALTER TABLE groups ADD COLUMN IF NOT EXISTS invitable boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  purpose text NOT NULL CHECK (char_length(purpose) BETWEEN 1 AND 100),
  inviter_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  max_uses integer NOT NULL CHECK (max_uses >= 1),
  use_count integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (use_count >= 0 AND use_count <= max_uses)
);

-- The one-time form id of the leader's form, stored as an HMAC. UNIQUE, so a reloaded form cannot
-- make a second invitation. NULL for rows made before the column existed.
ALTER TABLE invitations ADD COLUMN IF NOT EXISTS form_id text UNIQUE;

CREATE INDEX IF NOT EXISTS invitations_inviter_expires_idx ON invitations (inviter_id, expires_at);

CREATE TABLE IF NOT EXISTS invitation_groups (
  invitation_id uuid NOT NULL REFERENCES invitations(id) ON DELETE CASCADE,
  group_id bigint NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  PRIMARY KEY (invitation_id, group_id)
);
