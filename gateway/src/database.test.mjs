import test from "node:test";
import assert from "node:assert/strict";
import { createDatabase } from "./database.mjs";

test("database configuration is explicit", () => {
  assert.throws(() => createDatabase(""), /LIXH_BROWSER_DATABASE_URL is required/);
});

test("database migrations create durable identity and resource-bound token tables", async t => {
  const connectionString = process.env.LIXH_BROWSER_DATABASE_URL;
  if (!connectionString) {
    t.skip("PostgreSQL integration service is not configured");
    return;
  }
  const database = createDatabase(connectionString);
  t.after(() => database.close());
  await database.migrate();
  await database.migrate();
  const migrationCount = await database.pool.query("SELECT count(*)::int AS count FROM schema_migrations");
  assert.equal(migrationCount.rows[0].count, 11, "migrations must be idempotent");
  const result = await database.pool.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name = ANY($1::text[])
    ORDER BY table_name
  `, [[
    "app_users",
    "oauth_clients",
    "oauth_consents",
    "oauth_authorization_codes",
    "oauth_access_tokens",
    "oauth_refresh_tokens",
    "oauth_pending_authorizations",
    "gateway_login_sessions",
    "browser_session_ownership",
    "security_audit_events",
    "browser_extension_enrollments",
    "browser_extension_devices",
    "browser_extension_consents",
    "browser_extension_promotion_tasks",
    "schema_migrations"
  ]]);
  assert.equal(result.rowCount, 15);
  const resourceColumns = await database.pool.query(`
    SELECT table_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND column_name = 'resource'
      AND table_name = ANY($1::text[])
  `, [["oauth_authorization_codes", "oauth_access_tokens", "oauth_refresh_tokens"]]);
  assert.equal(resourceColumns.rowCount, 3);
  const clientResourceColumn = await database.pool.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'oauth_clients' AND column_name = 'allowed_resources'"
  );
  assert.equal(clientResourceColumn.rowCount, 1);
  const accessFamilyColumn = await database.pool.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'oauth_access_tokens' AND column_name = 'family_id'"
  );
  assert.equal(accessFamilyColumn.rowCount, 1);
  const lifecycleColumns = await database.pool.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'browser_session_ownership'
      AND column_name = ANY($1::text[])
  `, [["lifecycle_state", "worker_instance_id", "last_activity_at", "lost_at", "expired_at"]]);
  assert.equal(lifecycleColumns.rowCount, 5, "browser sessions must persist lifecycle and Runtime incarnation metadata");
  const cleanupColumns = await database.pool.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'browser_session_ownership'
      AND column_name = ANY($1::text[])
  `, [["runtime_cleanup_attempted_at", "runtime_cleanup_completed_at"]]);
  assert.equal(cleanupColumns.rowCount, 2, "expired Runtime cleanup must be retryable and observable");
});
