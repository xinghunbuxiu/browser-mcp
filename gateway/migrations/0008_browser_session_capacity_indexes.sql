-- Index the active set used by per-user capacity checks and TTL sweeps.
ALTER TABLE browser_session_ownership
  ALTER COLUMN last_activity_at SET NOT NULL;

CREATE INDEX browser_session_ownership_active_user_idx
  ON browser_session_ownership (user_id, created_at)
  WHERE lifecycle_state = 'active';

CREATE INDEX browser_session_ownership_active_idle_idx
  ON browser_session_ownership (last_activity_at, created_at)
  WHERE lifecycle_state = 'active';