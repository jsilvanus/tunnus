-- Accounts without an address (docs/invitations-plan.md, migration 030). A person may have no
-- email address: an invited person who has not given one signs in with a passkey only. Agents keep
-- their placeholder address. Idempotent, and safe on a database that already has accounts: every
-- existing row has an address, so the check below holds for all of them.

ALTER TABLE users ALTER COLUMN email DROP NOT NULL;

ALTER TABLE users ADD COLUMN IF NOT EXISTS joined_by_invite boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS invited_by uuid REFERENCES users(id) ON DELETE SET NULL;

-- Only a person who joined by invitation may lack an address, and never an administrator: the
-- database refuses the rest even if the application code is wrong.
DO $$
BEGIN
  -- Looked up on this table only: a constraint of the same name elsewhere must not stop this one.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'users_email_required_check' AND conrelid = 'users'::regclass) THEN
    ALTER TABLE users ADD CONSTRAINT users_email_required_check
      CHECK (email IS NOT NULL OR (joined_by_invite AND account_type = 'person' AND NOT is_admin));
  END IF;
END $$;

-- A pending address of a person who has none yet, waiting for the code (src/userEmail.js). One
-- row per person. Only the HMAC of the code is kept. A confirmed address goes to users.email.
CREATE TABLE IF NOT EXISTS user_email_requests (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email text NOT NULL,
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS user_email_requests_expires_idx ON user_email_requests (expires_at);

-- Every code mailed for such an address is also a row in email_codes, so the sending limits count it
-- (src/codes.js). Its interaction_uid is "user-email:<user id>".
ALTER TABLE email_codes DROP CONSTRAINT IF EXISTS email_codes_purpose_check;
ALTER TABLE email_codes ADD CONSTRAINT email_codes_purpose_check
  CHECK (purpose IN ('signup', 'login', 'agent_email', 'user_email'));
