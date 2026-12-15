-- Persist the distinction between explicit closure and loss of an in-memory Runtime context.
-- Existing open rows cannot be proven live after deployment, so they start as lost.
ALTER TABLE browser_session_ownership
  ADD COLUMN lifecycle_state text NOT NULL DEFAULT 'lost',
  ADD COLUMN worker_instance_id uuid,
  ADD COLUMN last_activity_at timestamptz,
  ADD COLUMN lost_at timestamptz,
  ADD COLUMN expired_at timestamptz;

UPDATE browser_session_ownership
SET lifecycle_state = CASE WHEN closed_at IS NULL THEN 'lost' ELSE 'closed' END,
    last_activity_at = COALESCE(last_activity_at, created_at),
    lost_at = CASE WHEN closed_at IS NULL THEN now() ELSE NULL END;

ALTER TABLE browser_session_ownership
  ADD CONSTRAINT browser_session_ownership_lifecycle_state_check
  CHECK (lifecycle_state IN ('active', 'lost', 'closed', 'expired'));

CREATE INDEX browser_session_ownership_lifecycle_idx
  ON browser_session_ownership (user_id, lifecycle_state, created_at DESC);
