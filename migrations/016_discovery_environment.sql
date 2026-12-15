ALTER TABLE discovery_services
  ADD COLUMN IF NOT EXISTS environment text
  CHECK (environment IS NULL OR environment ~ '^[a-z0-9_-]{1,32}$');

CREATE INDEX IF NOT EXISTS discovery_services_environment_idx ON discovery_services(environment);
