-- Optional email address of an agent (docs/agent-accounts-plan.md, phase 4b). A pending address
-- waits here until the owner types the code that was mailed to it. One row per agent. Only the
-- HMAC of the code is kept (src/agentEmail.js). A confirmed address goes to users.email.
CREATE TABLE IF NOT EXISTS agent_email_requests (
  agent_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email text NOT NULL,
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_email_requests_expires_idx ON agent_email_requests (expires_at);

-- Every code mailed for an agent address is also a row in email_codes, so that the per-address,
-- per-IP and daily sending limits of sign-in codes count it too (src/codes.js). The row is never
-- used to sign anyone in; its interaction_uid is "agent-email:<agent id>".
ALTER TABLE email_codes DROP CONSTRAINT IF EXISTS email_codes_purpose_check;
ALTER TABLE email_codes ADD CONSTRAINT email_codes_purpose_check
  CHECK (purpose IN ('signup', 'login', 'agent_email'));
