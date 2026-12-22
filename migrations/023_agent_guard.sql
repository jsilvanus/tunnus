-- Agents never hold user groups or admin tokens (docs/agent-accounts-plan.md, phase 6). The
-- picks an owner makes for an agent live in agent_groups; the application refuses the other paths
-- with 409 agent_account. These triggers are the database-level backstop: any insert or move of a
-- row onto an agent fails with SQLSTATE 23514 and the message agent_account.
CREATE OR REPLACE FUNCTION refuse_agent_account() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND account_type = 'agent') THEN
    RAISE EXCEPTION 'agent_account' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS user_groups_refuse_agent ON user_groups;
CREATE TRIGGER user_groups_refuse_agent
  BEFORE INSERT OR UPDATE OF user_id ON user_groups
  FOR EACH ROW EXECUTE FUNCTION refuse_agent_account();

DROP TRIGGER IF EXISTS admin_tokens_refuse_agent ON admin_tokens;
CREATE TRIGGER admin_tokens_refuse_agent
  BEFORE INSERT OR UPDATE OF user_id ON admin_tokens
  FOR EACH ROW EXECUTE FUNCTION refuse_agent_account();
