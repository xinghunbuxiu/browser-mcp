import { createHash, randomBytes, randomUUID } from "node:crypto";

const enrollmentLifetimeMs = 5 * 60 * 1000;

function digest(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function validCredential(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{40,128}$/.test(value);
}

function validVersion(value) {
  return typeof value === "string" && /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(value);
}

export function createBrowserExtensionStore(pool) {
  return {
    async createEnrollment(userId) {
      const challenge = randomBytes(32).toString("base64url");
      const id = randomUUID();
      const expiresAt = new Date(Date.now() + enrollmentLifetimeMs);
      await pool.query(
        `INSERT INTO browser_extension_enrollments
           (id, user_id, challenge_hash, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [id, userId, digest(challenge), expiresAt]
      );
      return { enrollmentId: id, challenge, expiresAt: expiresAt.toISOString() };
    },

    async completeEnrollment({ challenge, browserFamily, extensionVersion, credential }) {
      if (typeof challenge !== "string" || !/^[A-Za-z0-9_-]{40,128}$/.test(challenge)) {
        throw new Error("invalid_enrollment");
      }
      if (!["chrome", "edge"].includes(browserFamily)) throw new Error("invalid_browser_family");
      if (!validVersion(extensionVersion)) throw new Error("invalid_extension_version");
      if (!validCredential(credential)) throw new Error("invalid_device_credential");

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const enrollment = await client.query(
          `SELECT id, user_id
           FROM browser_extension_enrollments
           WHERE challenge_hash = $1 AND consumed_at IS NULL AND expires_at > now()
           FOR UPDATE`,
          [digest(challenge)]
        );
        if (!enrollment.rowCount) throw new Error("invalid_enrollment");
        const id = randomUUID();
        const inserted = await client.query(
          `INSERT INTO browser_extension_devices
             (id, user_id, credential_hash, browser_family, extension_version, last_seen_at)
           VALUES ($1, $2, $3, $4, $5, now())
           RETURNING id, user_id, browser_family, extension_version, created_at, last_seen_at`,
          [id, enrollment.rows[0].user_id, digest(credential), browserFamily, extensionVersion]
        );
        await client.query(
          "UPDATE browser_extension_enrollments SET consumed_at = now() WHERE id = $1",
          [enrollment.rows[0].id]
        );
        await client.query(
          `INSERT INTO security_audit_events
             (actor_user_id, event_type, subject_type, subject_id, outcome, metadata)
           VALUES ($1, 'browser_extension.device.enrolled', 'browser_extension_device', $2, 'success', $3::jsonb)`,
          [enrollment.rows[0].user_id, id, JSON.stringify({ browserFamily, extensionVersion })]
        );
        await client.query("COMMIT");
        return inserted.rows[0];
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },

    async authenticateDevice(credential) {
      if (!validCredential(credential)) return null;
      const result = await pool.query(
        `UPDATE browser_extension_devices
         SET last_seen_at = now()
         WHERE credential_hash = $1 AND status = 'active'
         RETURNING id, user_id, browser_family, extension_version`,
        [digest(credential)]
      );
      return result.rows[0] ?? null;
    },

    async touchDevice(deviceId) {
      await pool.query(
        `UPDATE browser_extension_devices
         SET last_seen_at = now()
         WHERE id = $1 AND status = 'active'`,
        [deviceId]
      );
    },

    async listDevices(userId) {
      const result = await pool.query(
        `SELECT id, browser_family AS "browserFamily",
                extension_version AS "extensionVersion", status,
                created_at AS "createdAt", last_seen_at AS "lastSeenAt",
                revoked_at AS "revokedAt"
         FROM browser_extension_devices
         WHERE user_id = $1
         ORDER BY created_at DESC, id DESC`,
        [userId]
      );
      return result.rows;
    },

    async revokeDevice(userId, deviceId, actorUserId = userId) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await client.query(
          `UPDATE browser_extension_devices
           SET status = 'revoked', revoked_at = COALESCE(revoked_at, now())
           WHERE id = $1 AND user_id = $2 AND status = 'active'
           RETURNING id`,
          [deviceId, userId]
        );
        if (!result.rowCount) {
          await client.query("COMMIT");
          return false;
        }
        await client.query(
          `UPDATE browser_extension_promotion_tasks
           SET status = 'expired'
           WHERE device_id = $1 AND status IN ('queued', 'sent')`,
          [deviceId]
        );
        await client.query(
          `INSERT INTO security_audit_events
             (actor_user_id, event_type, subject_type, subject_id, outcome)
           VALUES ($1, 'browser_extension.device.revoked', 'browser_extension_device', $2, 'success')`,
          [actorUserId, deviceId]
        );
        await client.query("COMMIT");
        return true;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },

    async setPromotionConsent(userId, granted, policyVersion) {
      if (typeof granted !== "boolean") throw new Error("invalid_consent");
      if (typeof policyVersion !== "string" || !/^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/.test(policyVersion)) {
        throw new Error("invalid_policy_version");
      }
      if (granted) {
        await pool.query(
          `INSERT INTO browser_extension_consents
             (user_id, consent_type, policy_version, granted_at, revoked_at)
           VALUES ($1, 'promotion', $2, now(), NULL)
           ON CONFLICT (user_id, consent_type) DO UPDATE
             SET policy_version = EXCLUDED.policy_version,
                 granted_at = now(), revoked_at = NULL`,
          [userId, policyVersion]
        );
      } else {
        await pool.query(
          `UPDATE browser_extension_consents
           SET revoked_at = COALESCE(revoked_at, now())
           WHERE user_id = $1 AND consent_type = 'promotion'`,
          [userId]
        );
        await pool.query(
          `UPDATE browser_extension_promotion_tasks
           SET status = 'expired'
           WHERE user_id = $1 AND status IN ('queued', 'sent')`,
          [userId]
        );
      }
      await pool.query(
        `INSERT INTO security_audit_events
           (actor_user_id, event_type, subject_type, subject_id, outcome, metadata)
         VALUES ($1, $2, 'browser_extension_consent', $4, 'success', $3::jsonb)`,
        [userId, granted ? "browser_extension.promotion_consent.granted" : "browser_extension.promotion_consent.revoked",
          JSON.stringify({ policyVersion }), String(userId)]
      );
      return { granted, policyVersion: granted ? policyVersion : null };
    },

    async getPromotionConsent(userId) {
      const result = await pool.query(
        `SELECT policy_version AS "policyVersion", granted_at AS "grantedAt"
         FROM browser_extension_consents
         WHERE user_id = $1 AND consent_type = 'promotion' AND revoked_at IS NULL`,
        [userId]
      );
      return result.rows[0] ? { granted: true, ...result.rows[0] } : { granted: false, policyVersion: null, grantedAt: null };
    }
  };
}
