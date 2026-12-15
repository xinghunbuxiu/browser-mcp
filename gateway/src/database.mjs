import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Pool } = pg;
const migrationDirectory = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
const migrationLockId = 781_204_991;

export function createDatabase(connectionString) {
  if (!connectionString) throw new Error("LIXH_BROWSER_DATABASE_URL is required");
  const pool = new Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    application_name: "lixh-browser-gateway"
  });
  return {
    pool,
    async migrate() {
      const client = await pool.connect();
      try {
        await client.query("SELECT pg_advisory_lock($1)", [migrationLockId]);
        await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
        const files = (await readdir(migrationDirectory)).filter(name => /^[0-9]+_[a-z0-9_]+\.sql$/.test(name)).sort();
        for (const name of files) {
          const sql = await readFile(join(migrationDirectory, name), "utf8");
          const checksum = createHash("sha256").update(sql).digest("hex");
          const existing = await client.query("SELECT checksum FROM schema_migrations WHERE version = $1", [name]);
          if (existing.rowCount) {
            if (existing.rows[0].checksum !== checksum) throw new Error(`Applied migration was modified: ${name}`);
            continue;
          }
          await client.query("BEGIN");
          try {
            await client.query(sql);
            await client.query("INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)", [name, checksum]);
            await client.query("COMMIT");
          } catch (error) {
            await client.query("ROLLBACK");
            throw new Error(`Database migration failed: ${name}`, { cause: error });
          }
        }
      } finally {
        try { await client.query("SELECT pg_advisory_unlock($1)", [migrationLockId]); }
        finally { client.release(); }
      }
    },
    async close() {
      await pool.end();
    }
  };
}
