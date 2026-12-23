-- Reactivation and retention (docs/invitations-plan.md, migration 034). `inactive_disabled_at` is set
-- only when an account is disabled for inactivity (phase 5 writes it first). A leader may reactivate
-- only such an account, so an administrator's disabling can never be undone by a leader. Idempotent,
-- and safe on a database that has data: every existing row has both columns NULL.

ALTER TABLE users ADD COLUMN IF NOT EXISTS inactive_disabled_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS retention_from timestamptz;

DO $$
BEGIN
  -- Looked up on this table only: a constraint of the same name elsewhere must not stop this one.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'users_inactive_disabled_check' AND conrelid = 'users'::regclass) THEN
    ALTER TABLE users ADD CONSTRAINT users_inactive_disabled_check
      CHECK (inactive_disabled_at IS NULL OR status = 'disabled');
  END IF;
END $$;
