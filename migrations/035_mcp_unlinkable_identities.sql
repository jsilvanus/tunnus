-- Unlinkable MCP identities: sessions for references, manual references, spoken forms.
-- Only additive, except the cascade change below (the previous release never relies on SET NULL).

CREATE TABLE IF NOT EXISTS mcp_identity_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  auth_kind text NOT NULL CHECK (auth_kind IN ('oauth', 'admin_token')),
  auth_client_key text NOT NULL,
  session_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  UNIQUE (owner_user_id, auth_kind, auth_client_key, session_hash)
);
CREATE INDEX IF NOT EXISTS mcp_identity_sessions_expiry_idx
  ON mcp_identity_sessions (expires_at);

-- Throwaway references made under the old rules (shared per credential, preferred aliases) go.
DELETE FROM mcp_identity_refs;

ALTER TABLE mcp_identity_refs
  ADD COLUMN IF NOT EXISTS session_id uuid REFERENCES mcp_identity_sessions(id) ON DELETE CASCADE;
ALTER TABLE mcp_identity_refs
  ADD COLUMN IF NOT EXISTS manual boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS mcp_identity_refs_session_subject_idx
  ON mcp_identity_refs (session_id, subject_id)
  WHERE revoked_at IS NULL AND NOT manual AND session_id IS NOT NULL;

ALTER TABLE mcp_pseudonyms
  ADD COLUMN IF NOT EXISTS spoken_forms text[] NOT NULL DEFAULT '{}';

-- Leftovers of deleted users: subjects with no account and no label carry nothing worth keeping.
-- Subjects with a label are external people the owner added, and stay.
DELETE FROM mcp_identity_subjects WHERE tunnus_user_id IS NULL AND label = '';

-- A deleted account takes its owner-directory subject with its label, notes and references.
DO $$
DECLARE
  fk_name text;
BEGIN
  SELECT c.conname INTO fk_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
   WHERE c.conrelid = 'mcp_identity_subjects'::regclass
     AND c.contype = 'f'
     AND c.confrelid = 'users'::regclass
     AND a.attname = 'tunnus_user_id';
  IF fk_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE mcp_identity_subjects DROP CONSTRAINT %I', fk_name);
  END IF;
  ALTER TABLE mcp_identity_subjects
    ADD CONSTRAINT mcp_identity_subjects_tunnus_user_id_fkey
    FOREIGN KEY (tunnus_user_id) REFERENCES users(id) ON DELETE CASCADE;
END $$;
