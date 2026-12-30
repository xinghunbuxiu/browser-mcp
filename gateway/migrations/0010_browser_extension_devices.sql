-- Minimal durable storage for user-authorized browser extension devices.
-- Pairing and command delivery are implemented by Gateway APIs in follow-up changes.

CREATE TABLE browser_extension_enrollments (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  challenge_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX browser_extension_enrollments_owner_expiry_idx
  ON browser_extension_enrollments (user_id, expires_at)
  WHERE consumed_at IS NULL;

CREATE TABLE browser_extension_devices (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  credential_hash bytea NOT NULL UNIQUE,
  browser_family text NOT NULL CHECK (browser_family IN ('chrome', 'edge')),
  extension_version text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);

CREATE INDEX browser_extension_devices_owner_idx
  ON browser_extension_devices (user_id, created_at DESC);

CREATE TABLE browser_extension_consents (
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  consent_type text NOT NULL CHECK (consent_type IN ('promotion')),
  policy_version text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (user_id, consent_type)
);

CREATE INDEX browser_extension_devices_active_idx
  ON browser_extension_devices (last_seen_at DESC)
  WHERE status = 'active';
