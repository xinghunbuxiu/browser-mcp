CREATE TABLE browser_extension_promotion_tasks (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES browser_extension_devices(id) ON DELETE CASCADE,
  source_session_id uuid NOT NULL,
  target_url text NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'sent', 'opened', 'failed', 'rejected', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  sent_at timestamptz,
  acknowledged_at timestamptz,
  result_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (user_id, source_session_id),
  CHECK (target_url ~ '^https://')
);

CREATE INDEX browser_extension_promotion_tasks_pending_idx
  ON browser_extension_promotion_tasks (device_id, expires_at)
  WHERE status = 'queued';

CREATE INDEX browser_extension_promotion_tasks_owner_idx
  ON browser_extension_promotion_tasks (user_id, created_at DESC);
