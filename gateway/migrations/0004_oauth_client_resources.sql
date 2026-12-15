-- Persist the exact resource audiences each OAuth client may request.
ALTER TABLE oauth_clients
  ADD COLUMN IF NOT EXISTS allowed_resources text[] NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS oauth_clients_status_idx
  ON oauth_clients (status, created_at DESC);
