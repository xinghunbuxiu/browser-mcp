import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const script = join(repoRoot, "deploy/preflight.mjs");

function validEnv(overrides = {}) {
  const values = {
    LIXH_BROWSER_DATABASE_PASSWORD: "0123456789abcdef".repeat(4),
    LIXH_BROWSER_WORKER_TOKEN: "worker-token-that-is-long-enough-0123456789",
    LIXH_BROWSER_BOOTSTRAP_USERNAME: "admin",
    LIXH_BROWSER_BOOTSTRAP_PASSWORD: "unique-bootstrap-password-2026",
    LIXH_BROWSER_CONSOLE_ORIGIN: "https://browser.example.net",
    LIXH_BROWSER_OAUTH_ISSUER: "https://browser.example.net",
    LIXH_BROWSER_RESOURCE_AUDIENCE: "https://browser.example.net/mcp",
    ...overrides
  };
  return Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n") + "\n";
}

async function runPreflight(source, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "lixh-preflight-"));
  const envPath = join(dir, options.filename ?? ".env");
  await writeFile(envPath, source, { mode: 0o600 });
  await chmod(envPath, options.mode ?? 0o600);
  const result = spawnSync(process.execPath, [script, "--env-file", options.relative ? ".env" : envPath], {
    cwd: options.relative ? dir : repoRoot,
    encoding: "utf8"
  });
  await rm(dir, { recursive: true, force: true });
  return result;
}

test("deployment preflight accepts a complete independent secret and URL configuration", async () => {
  const result = await runPreflight(validEnv());
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /deployment preflight passed/);
});

test("deployment preflight resolves a relative env path independently of repository cwd", async () => {
  const result = await runPreflight(validEnv(), { relative: true });
  assert.equal(result.status, 0, result.stderr);
});

test("deployment preflight rejects duplicate environment keys", async () => {
  const result = await runPreflight(validEnv() + "LIXH_BROWSER_WORKER_TOKEN=another-worker-secret-value\n");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Duplicate setting: LIXH_BROWSER_WORKER_TOKEN/);
});

test("deployment preflight rejects placeholder and weak secrets", async () => {
  const placeholder = await runPreflight(validEnv({
    LIXH_BROWSER_WORKER_TOKEN: "replace-with-a-long-random-worker-token"
  }));
  assert.notEqual(placeholder.status, 0);
  assert.match(placeholder.stderr, /placeholder value/);

  const weak = await runPreflight(validEnv({
    LIXH_BROWSER_WORKER_TOKEN: "short"
  }));
  assert.notEqual(weak.status, 0);
  assert.match(weak.stderr, /at least 32 characters/);
});

test("deployment preflight rejects reused secrets", async () => {
  const shared = "a".repeat(64);
  const result = await runPreflight(validEnv({
    LIXH_BROWSER_DATABASE_PASSWORD: shared,
    LIXH_BROWSER_WORKER_TOKEN: shared,
    LIXH_BROWSER_BOOTSTRAP_PASSWORD: shared
  }));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must be independent/);
});

test("deployment preflight rejects inconsistent public origins and resource paths", async () => {
  const mismatch = await runPreflight(validEnv({
    LIXH_BROWSER_OAUTH_ISSUER: "https://oauth.example.net"
  }));
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /Console Origin and OAuth Issuer must be identical/);

  const wrongPath = await runPreflight(validEnv({
    LIXH_BROWSER_RESOURCE_AUDIENCE: "https://browser.example.net/"
  }));
  assert.notEqual(wrongPath.status, 0);
  assert.match(wrongPath.stderr, /path \/mcp/);
});

test("deployment preflight rejects broadly readable environment files", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX file mode checks are not available on Windows");
    return;
  }
  const result = await runPreflight(validEnv(), { mode: 0o644 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /permissions are too broad/);
});
