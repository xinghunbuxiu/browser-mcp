-- Bind the user's consent decision to the exact authorization request shown in the UI.
CREATE TABLE IF NOT EXISTS oauth_pending_authorizations (
  request_hash bytea PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  client_id text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  state text NOT NULL,
  scopes text[] NOT NULL,
  resource text NOT NULL,
  code_challenge text NOT NULL,
  nonce text,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS oauth_pending_authorizations_expiry_idx
  ON oauth_pending_authorizations (expires_at);
