-- Joining by invitation (docs/invitations-plan.md, migration 032). A person who opens a link makes
-- an account with a passkey, or an existing person joins with the groups of the link. Idempotent,
-- and safe on a database that already has accounts: every existing row has pending_approval false,
-- so the check below holds for all of them.

-- A person who joined through a link for several people waits until a leader approves them by name.
-- The account is disabled while it waits, so it cannot sign in to a client (src/inviteJoin.js).
ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_approval boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  -- Looked up on this table only: a constraint of the same name elsewhere must not stop this one.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'users_pending_disabled_check' AND conrelid = 'users'::regclass) THEN
    ALTER TABLE users ADD CONSTRAINT users_pending_disabled_check
      CHECK (NOT pending_approval OR status = 'disabled');
  END IF;
END $$;

-- One row per join: a new account, or an existing person who used the link. Every row counts as one
-- use of the link (invitations.use_count). 'pending' waits for a leader; 'approved' gave the groups.
CREATE TABLE IF NOT EXISTS invitation_joins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid NOT NULL REFERENCES invitations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state text NOT NULL CHECK (state IN ('pending', 'approved')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  UNIQUE (invitation_id, user_id)
);

CREATE INDEX IF NOT EXISTS invitation_joins_user_idx ON invitation_joins (user_id);
CREATE INDEX IF NOT EXISTS invitation_joins_pending_idx ON invitation_joins (created_at) WHERE state = 'pending';

-- Challenges of the invitation pages (a new account's passkey) and of account recovery (migration 033).
ALTER TABLE passkey_challenges DROP CONSTRAINT IF EXISTS passkey_challenges_purpose_check;
ALTER TABLE passkey_challenges ADD CONSTRAINT passkey_challenges_purpose_check
  CHECK (purpose IN ('signin', 'account_signin', 'register', 'verify', 'invite', 'recover'));
