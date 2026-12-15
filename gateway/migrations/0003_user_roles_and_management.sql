-- Distinguish platform administrators from ordinary browser users.
ALTER TABLE app_users
  ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'user'
  CHECK (role IN ('admin', 'user'));

CREATE INDEX IF NOT EXISTS app_users_status_role_idx
  ON app_users (status, role);
