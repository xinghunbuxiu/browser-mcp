import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual, randomUUID } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const passwordBytes = 64;
const sessionLifetimeMs = 8 * 60 * 60 * 1000;

function digest(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, passwordBytes, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$16384$8$1$${salt.toString("base64url")}$${Buffer.from(derived).toString("base64url")}`;
}

async function verifyPassword(password, encoded) {
  const [algorithm, n, r, p, saltValue, hashValue] = String(encoded).split("$");
  if (algorithm !== "scrypt" || n !== "16384" || r !== "8" || p !== "1" || !saltValue || !hashValue) return false;
  const salt = Buffer.from(saltValue, "base64url");
  const expected = Buffer.from(hashValue, "base64url");
  if (salt.length !== 16 || expected.length !== passwordBytes) return false;
  const derived = Buffer.from(await scrypt(password, salt, expected.length, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }));
  return timingSafeEqual(derived, expected);
}

export function createAuthStore(pool) {
  return {
    async bootstrapAdministrator(username, password) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1)", [781204992]);
        const existing = await client.query("SELECT id FROM app_users LIMIT 1");
        if (existing.rowCount === 0) {
          if (!username || typeof password !== "string" || password.length < 12 || password.length > 1024) {
            throw new Error("First startup requires LIXH_BROWSER_BOOTSTRAP_USERNAME and a 12-1024 character LIXH_BROWSER_BOOTSTRAP_PASSWORD");
          }
          const passwordHash = await hashPassword(password);
          await client.query(
            "INSERT INTO app_users (id, username, password_hash, role) VALUES ($1, $2, $3, 'admin')",
            [randomUUID(), username, passwordHash]
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      const count = await pool.query("SELECT count(*)::int AS count FROM app_users WHERE status = 'active' AND role = 'admin'");
      if (count.rows[0].count === 0) throw new Error("No active Gateway administrator exists");
    },

    async authenticate(username, password) {
      const result = await pool.query(
        "SELECT id, username, password_hash, role FROM app_users WHERE username = $1 AND status = 'active'",
        [username]
      );
      if (!result.rowCount || !await verifyPassword(password, result.rows[0].password_hash)) return null;
      const user = result.rows[0];
      await pool.query("UPDATE app_users SET last_login_at = now() WHERE id = $1", [user.id]);
      return { id: user.id, username: user.username, role: user.role };
    },

    async listUsers() {
      const result = await pool.query(
        "SELECT id, username, role, status, created_at, last_login_at FROM app_users ORDER BY created_at, username"
      );
      return result.rows;
    },

    async changePassword(userId, currentPassword, newPassword, actorUserId) {
      if (typeof currentPassword !== "string" || currentPassword.length < 1 || currentPassword.length > 1024) {
        throw new Error("Current password is required");
      }
      if (typeof newPassword !== "string" || newPassword.length < 12 || newPassword.length > 1024) {
        throw new Error("New password must be 12-1024 characters");
      }
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const account = await client.query(
          "SELECT id, password_hash FROM app_users WHERE id = $1 AND status = 'active' FOR UPDATE",
          [userId]
        );
        if (!account.rowCount || !await verifyPassword(currentPassword, account.rows[0].password_hash)) {
          throw new Error("Current password is incorrect");
        }
        if (await verifyPassword(newPassword, account.rows[0].password_hash)) {
          throw new Error("New password must differ from the current password");
        }
        const passwordHash = await hashPassword(newPassword);
        await client.query(
          "UPDATE app_users SET password_hash = $2, updated_at = now() WHERE id = $1",
          [userId, passwordHash]
        );
        await client.query(
          "UPDATE gateway_login_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
          [userId]
        );
        await client.query(
          "UPDATE oauth_access_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
          [userId]
        );
        await client.query(
          "UPDATE oauth_refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
          [userId]
        );
        await client.query(
          "UPDATE oauth_consents SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
          [userId]
        );
        const closedSessions = await client.query(
          "UPDATE browser_session_ownership SET lifecycle_state = 'closed', closed_at = now() WHERE user_id = $1 AND lifecycle_state = 'active' RETURNING worker_session_id",
          [userId]
        );
        await client.query(
          "INSERT INTO security_audit_events (actor_user_id, event_type, subject_type, subject_id, outcome, metadata) VALUES ($1, 'identity.user.password_changed', 'user', $2, 'success', $3::jsonb)",
          [actorUserId, userId, JSON.stringify({ revokedLoginSessions: true, revokedOAuthGrants: true, closedBrowserSessions: closedSessions.rowCount })]
        );
        await client.query("COMMIT");
        return { closedBrowserSessionIds: closedSessions.rows.map(row => row.worker_session_id) };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async createUser(username, password, actorUserId) {
      if (typeof username !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$/.test(username)) {
        throw new Error("Username must be 3-64 characters using letters, numbers, dot, underscore or hyphen");
      }
      if (typeof password !== "string" || password.length < 12 || password.length > 1024) {
        throw new Error("Password must be 12-1024 characters");
      }
      const passwordHash = await hashPassword(password);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const inserted = await client.query(
          "INSERT INTO app_users (id, username, password_hash, role) VALUES ($1, $2, $3, 'user') RETURNING id, username, role, status, created_at",
          [randomUUID(), username, passwordHash]
        );
        await client.query(
          "INSERT INTO security_audit_events (actor_user_id, event_type, subject_type, subject_id, outcome) VALUES ($1, 'identity.user.created', 'user', $2, 'success')",
          [actorUserId, inserted.rows[0].id]
        );
        await client.query("COMMIT");
        return inserted.rows[0];
      } catch (error) {
        await client.query("ROLLBACK");
        if (error.code === "23505") throw new Error("username already exists", { cause: error });
        throw error;
      } finally {
        client.release();
      }
    },

    async setUserStatus(userId, status, actorUserId) {
      if (!["active", "disabled", "locked"].includes(status)) throw new Error("Invalid user status");
      if (userId === actorUserId && status !== "active") throw new Error("Administrators cannot disable their own account");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const target = await client.query("SELECT id, role, status FROM app_users WHERE id = $1 FOR UPDATE", [userId]);
        if (!target.rowCount) {
          await client.query("ROLLBACK");
          return null;
        }
        if (target.rows[0].role === "admin" && status !== "active") {
          const admins = await client.query("SELECT count(*)::int AS count FROM app_users WHERE role = 'admin' AND status = 'active'");
          if (admins.rows[0].count <= 1) throw new Error("Cannot disable the last active administrator");
        }
        const updated = await client.query(
          "UPDATE app_users SET status = $2, updated_at = now() WHERE id = $1 RETURNING id, username, role, status",
          [userId, status]
        );
        let closedBrowserSessionIds = [];
        if (status !== "active") {
          await client.query(
            "UPDATE gateway_login_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
            [userId]
          );
          await client.query(
            "UPDATE oauth_access_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
            [userId]
          );
          await client.query(
            "UPDATE oauth_refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
            [userId]
          );
          await client.query(
            "UPDATE oauth_consents SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
            [userId]
          );
          const closedSessions = await client.query(
            "UPDATE browser_session_ownership SET lifecycle_state = 'closed', closed_at = now() WHERE user_id = $1 AND lifecycle_state = 'active' RETURNING worker_session_id",
            [userId]
          );
          closedBrowserSessionIds = closedSessions.rows.map(row => row.worker_session_id);
        }
        await client.query(
          "INSERT INTO security_audit_events (actor_user_id, event_type, subject_type, subject_id, outcome, metadata) VALUES ($1, 'identity.user.status_changed', 'user', $2, 'success', $3::jsonb)",
          [actorUserId, userId, JSON.stringify({ status, closedBrowserSessions: closedBrowserSessionIds.length })]
        );
        await client.query("COMMIT");
        return { ...updated.rows[0], closedBrowserSessionIds };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async createSession(userId) {
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + sessionLifetimeMs);
      await pool.query(
        "INSERT INTO gateway_login_sessions (id, user_id, session_hash, expires_at) VALUES ($1, $2, $3, $4)",
        [randomUUID(), userId, digest(token), expiresAt]
      );
      return { token, expiresAt };
    },

    async findSession(token) {
      if (!token) return null;
      const result = await pool.query(
        `SELECT u.id, u.username, u.role
         FROM gateway_login_sessions s
         JOIN app_users u ON u.id = s.user_id
         WHERE s.session_hash = $1
           AND s.revoked_at IS NULL
           AND s.expires_at > now()
           AND u.status = 'active'`,
        [digest(token)]
      );
      if (!result.rowCount) return null;
      await pool.query(
        "UPDATE gateway_login_sessions SET last_seen_at = now() WHERE session_hash = $1",
        [digest(token)]
      );
      return { id: result.rows[0].id, username: result.rows[0].username, role: result.rows[0].role };
    },

    async revokeSession(token) {
      if (!token) return;
      await pool.query(
        "UPDATE gateway_login_sessions SET revoked_at = now() WHERE session_hash = $1 AND revoked_at IS NULL",
        [digest(token)]
      );
    }
  };
}

export const authSessionLifetimeSeconds = Math.floor(sessionLifetimeMs / 1000);
