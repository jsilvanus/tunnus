ALTER TABLE users
  ADD COLUMN IF NOT EXISTS profile_photo_id uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS profile_photo bytea,
  ADD COLUMN IF NOT EXISTS profile_photo_mime text,
  ADD COLUMN IF NOT EXISTS profile_photo_updated_at timestamptz;
