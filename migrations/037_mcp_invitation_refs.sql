-- References to invitations, per MCP session (restricted identity modes). Kept apart from
-- mcp_identity_subjects, so an invitation never reads as a person. Rows go with their session, and
-- a reference lives as long as its session (the session row holds the expiry).
CREATE TABLE IF NOT EXISTS mcp_invitation_refs (
  handle text PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES mcp_identity_sessions(id) ON DELETE CASCADE,
  invitation_id uuid NOT NULL REFERENCES invitations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, invitation_id)
);
CREATE INDEX IF NOT EXISTS mcp_invitation_refs_session_idx ON mcp_invitation_refs (session_id);
