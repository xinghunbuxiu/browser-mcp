-- Bind delegated credentials to a protected resource and support confidential clients.
-- This migration is additive and safe to apply after 0001.

ALTER TABLE oauth_clients
  ADD COLUMN IF NOT EXISTS client_secret_hash bytea;

ALTER TABLE oauth_clients
  ADD CONSTRAINT oauth_clients_auth_method_check
  CHECK (
    (client_type = 'public' AND token_endpoint_auth_method = 'none' AND client_secret_hash IS NULL)
    OR
    (client_type = 'confidential' AND token_endpoint_auth_method IN ('client_secret_basic', 'client_secret_post') AND client_secret_hash IS NOT NULL)
  );

ALTER TABLE oauth_authorization_codes
  ADD COLUMN IF NOT EXISTS resource text NOT NULL DEFAULT '';

ALTER TABLE oauth_access_tokens
  ADD COLUMN IF NOT EXISTS resource text NOT NULL DEFAULT '';

ALTER TABLE oauth_refresh_tokens
  ADD COLUMN IF NOT EXISTS resource text NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS oauth_access_tokens_resource_idx
  ON oauth_access_tokens (resource, expires_at)
  WHERE revoked_at IS NULL;
