import { randomUUID } from "node:crypto";

const taskLifetimeMs = 2 * 60 * 1000;

export function createBrowserExtensionPromotionTaskStore(pool) {
  return {
    async enqueue({ userId, deviceId, sourceSessionId, targetUrl }) {
      const id = randomUUID();
      const expiresAt = new Date(Date.now() + taskLifetimeMs);
      const result = await pool.query(
        `INSERT INTO browser_extension_promotion_tasks
           (id, user_id, device_id, source_session_id, target_url, expires_at)
         SELECT $1, $2, $3, $4, $5, $6
         WHERE EXISTS (
           SELECT 1 FROM browser_extension_devices
           WHERE id = $3 AND user_id = $2 AND status = 'active'
         )
         ON CONFLICT (user_id, source_session_id) DO NOTHING
         RETURNING id, device_id AS "deviceId", target_url AS "targetUrl",
                   status, expires_at AS "expiresAt"`,
        [id, userId, deviceId, sourceSessionId, targetUrl, expiresAt]
      );
      return result.rows[0] ?? null;
    },

    async markSent(taskId, deviceId) {
      const result = await pool.query(
        `UPDATE browser_extension_promotion_tasks
         SET status = 'sent', sent_at = now()
         WHERE id = $1 AND device_id = $2 AND status = 'queued' AND expires_at > now()
         RETURNING id`,
        [taskId, deviceId]
      );
      return result.rowCount === 1;
    },

    async acknowledge({ taskId, deviceId, status, tabId }) {
      if (!["opened", "failed", "rejected"].includes(status)) return false;
      const result = await pool.query(
        `UPDATE browser_extension_promotion_tasks
         SET status = CASE WHEN expires_at <= now() THEN 'expired' ELSE $3 END,
             acknowledged_at = now(),
             result_metadata = jsonb_build_object('tabId', $4::text)
         WHERE id = $1 AND device_id = $2 AND status = 'sent'
         RETURNING status`,
        [taskId, deviceId, status, tabId == null ? null : String(tabId)]
      );
      return result.rows[0]?.status === status;
    },

    async expireQueued() {
      const result = await pool.query(
        `UPDATE browser_extension_promotion_tasks
         SET status = 'expired'
         WHERE status IN ('queued', 'sent') AND expires_at <= now()`
      );
      return result.rowCount;
    }
  };
}
