-- Associate access tokens with the refresh-token family that issued them.
ALTER TABLE oauth_access_tokens
  ADD COLUMN IF NOT EXISTS family_id uuid;

CREATE INDEX IF NOT EXISTS oauth_access_tokens_family_idx
  ON oauth_access_tokens (family_id)
  WHERE revoked_at IS NULL;
