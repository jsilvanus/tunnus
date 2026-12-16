ALTER TABLE discovery_services
  ADD COLUMN IF NOT EXISTS ui_url text CHECK (ui_url IS NULL OR ui_url ~ '^https?://'),
  ADD COLUMN IF NOT EXISTS mcp_url text CHECK (mcp_url IS NULL OR mcp_url ~ '^https?://'),
  ADD COLUMN IF NOT EXISTS openapi_url text CHECK (openapi_url IS NULL OR openapi_url ~ '^https?://'),
  ADD COLUMN IF NOT EXISTS endpoints jsonb NOT NULL DEFAULT '{}'::jsonb;
