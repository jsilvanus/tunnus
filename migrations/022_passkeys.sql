-- Passkeys (docs/passkeys-plan.md, phase 1). A passkey belongs to a person account only.

-- Random id sent to the browser as the WebAuthn user handle. Made the first time it is needed.
ALTER TABLE users ADD COLUMN IF NOT EXISTS passkey_user_handle text UNIQUE;

CREATE TABLE IF NOT EXISTS passkeys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE,
  public_key bytea NOT NULL,
  counter bigint NOT NULL DEFAULT 0,
  transports text[] NOT NULL DEFAULT '{}',
  device_type text NOT NULL CHECK (device_type IN ('singleDevice', 'multiDevice')),
  backed_up boolean NOT NULL DEFAULT false,
  rp_id text NOT NULL,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

CREATE INDEX IF NOT EXISTS passkeys_user_idx ON passkeys (user_id);

-- One row per browser that is in the middle of a passkey ceremony. Used once, then deleted.
CREATE TABLE IF NOT EXISTS passkey_challenges (
  binding text PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('signin', 'account_signin', 'register', 'verify')),
  challenge text NOT NULL,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS passkey_challenges_expires_idx ON passkey_challenges (expires_at);

-- Agents never have passkeys. The code refuses them too; this trigger is the database's check.
CREATE OR REPLACE FUNCTION passkeys_person_only() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND account_type = 'person') THEN
    RAISE EXCEPTION 'passkeys are for person accounts only';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS passkeys_person_only ON passkeys;
CREATE TRIGGER passkeys_person_only
  BEFORE INSERT OR UPDATE OF user_id ON passkeys
  FOR EACH ROW EXECUTE FUNCTION passkeys_person_only();
