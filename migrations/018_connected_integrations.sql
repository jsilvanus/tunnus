CREATE TABLE IF NOT EXISTS connected_integrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id text NOT NULL REFERENCES oidc_clients(client_id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  connection_ref text NOT NULL CHECK (char_length(connection_ref) BETWEEN 1 AND 128),
  account_label text CHECK (account_label IS NULL OR char_length(account_label) <= 128),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reauthorization_required', 'disconnected')),
  manage_url text CHECK (manage_url IS NULL OR manage_url ~ '^https?://'),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, client_id, provider, connection_ref)
);

CREATE INDEX IF NOT EXISTS connected_integrations_user_idx ON connected_integrations(user_id);
CREATE INDEX IF NOT EXISTS connected_integrations_client_idx ON connected_integrations(client_id);
