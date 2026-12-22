-- Browser approval of agent sign-ins (docs/agent-accounts-plan.md, phase 4). One row per
-- interaction: the agent's page shows a code, the owner approves it in their own browser, and the
-- agent's page then finishes the sign-in. The code is never stored: it is derived from
-- request_id with a server secret, and only its HMAC is kept (src/agentLogins.js).
CREATE TABLE IF NOT EXISTS agent_logins (
  id bigserial PRIMARY KEY,
  interaction_uid text NOT NULL UNIQUE,
  request_id uuid NOT NULL,
  code_hash text NOT NULL,
  client_id text NOT NULL,
  resources text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  approved_agent_id uuid REFERENCES users(id) ON DELETE CASCADE,
  approved_by uuid REFERENCES users(id) ON DELETE CASCADE,
  consumed_at timestamptz
);

CREATE INDEX IF NOT EXISTS agent_logins_code_idx ON agent_logins (code_hash);
CREATE INDEX IF NOT EXISTS agent_logins_expires_idx ON agent_logins (expires_at);
