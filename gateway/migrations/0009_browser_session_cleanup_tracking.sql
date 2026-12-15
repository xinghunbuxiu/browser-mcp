-- Track Runtime cleanup separately from lifecycle expiry so transient close failures retry.
ALTER TABLE browser_session_ownership
  ADD COLUMN runtime_cleanup_attempted_at timestamptz,
  ADD COLUMN runtime_cleanup_completed_at timestamptz;
CREATE INDEX browser_session_ownership_expired_cleanup_idx
  ON browser_session_ownership (runtime_cleanup_attempted_at, expired_at)
  WHERE lifecycle_state = 'expired' AND runtime_cleanup_completed_at IS NULL;