-- New MCP credentials start in 'ref_only'. Existing ones keep what they have: additive only.

-- Rows written before this migration were chosen. Rows added below are not.
ALTER TABLE mcp_client_settings
  ADD COLUMN IF NOT EXISTS chosen boolean NOT NULL DEFAULT true;

-- Existing MCP grants (OAuth clients) that never had a mode: open, marked as not chosen.
-- Odd payloads are skipped; a grant of a deleted account is skipped.
INSERT INTO mcp_client_settings (owner_user_id, auth_kind, auth_client_key, identity_mode, chosen)
SELECT DISTINCT u.id, 'oauth', g.client_id, 'open', false
  FROM (
    SELECT p.payload->>'accountId' AS account_id,
           p.payload->>'clientId' AS client_id,
           p.payload->'openid'->>'scope' AS openid_scope,
           CASE WHEN jsonb_typeof(p.payload->'resources') = 'object'
                THEN p.payload->'resources' ELSE '{}'::jsonb END AS resources
      FROM oidc_payloads p
     WHERE p.type = 'Grant'
       AND jsonb_typeof(p.payload) = 'object'
       AND (p.expires_at IS NULL OR p.expires_at > now())
  ) g
  JOIN users u ON u.id::text = g.account_id
 WHERE g.client_id IS NOT NULL
   AND (
     g.openid_scope ~ '(^|\s)mcp(\s|$)'
     OR EXISTS (
       SELECT 1 FROM jsonb_each_text(g.resources) r
        WHERE r.value ~ '(^|\s)mcp(\s|$)'
     )
   )
ON CONFLICT (owner_user_id, auth_kind, auth_client_key) DO NOTHING;

-- Existing admin tokens that are live: open (as before), marked as not chosen.
INSERT INTO mcp_client_settings (owner_user_id, auth_kind, auth_client_key, identity_mode, chosen)
SELECT t.user_id, 'admin_token', t.id::text, 'open', false
  FROM admin_tokens t
 WHERE t.revoked_at IS NULL AND t.expires_at > now()
ON CONFLICT (owner_user_id, auth_kind, auth_client_key) DO NOTHING;
