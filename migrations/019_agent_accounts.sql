-- Agent accounts (docs/agent-accounts-plan.md, phase 1). An agent is a users row with an owner.
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT 'person';
ALTER TABLE users ADD COLUMN IF NOT EXISTS owner_user_id uuid REFERENCES users(id) ON DELETE CASCADE;
-- Set when an administrator disables an agent (PATCH /users/:id). Only the owner's pause and
-- renew/resume paths honour it: an owner cannot resume or renew a locked agent. Cleared when an
-- administrator enables the agent. Always false for people.
ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_locked boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_account_type_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_account_type_check
      CHECK (account_type IN ('person', 'agent'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_owner_matches_type_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_owner_matches_type_check
      CHECK ((account_type = 'agent') = (owner_user_id IS NOT NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_agent_not_admin_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_agent_not_admin_check
      CHECK (account_type <> 'agent' OR NOT is_admin);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS users_owner_idx ON users (owner_user_id);

-- Groups an owner picks for an agent. Kept apart from user_groups, so agents never show up in
-- staff directory or group member lists.
CREATE TABLE IF NOT EXISTS agent_groups (
  agent_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id bigint NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, group_id)
);

CREATE INDEX IF NOT EXISTS agent_groups_group_idx ON agent_groups (group_id);

-- NULL: the name rule decides whether agents may hold the group (see src/agentRules.js).
ALTER TABLE groups ADD COLUMN IF NOT EXISTS agents_allowed boolean;
