import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startWorker(port) {
  const child = spawn(process.execPath, ["../dist/index.js"], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, PORT: String(port), LIXH_BROWSER_WORKER_HOST: "127.0.0.1", LIXH_BROWSER_WORKER_TOKEN: "runtime-test-token" },
    stdio: ["ignore", "ignore", "pipe"]
  });
  let diagnostic = "";
  child.stderr.on("data", chunk => { diagnostic += chunk.toString(); });
  const base = `http://127.0.0.1:${port}`;
  let lastError;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Runtime exited before startup: " + diagnostic);
    try {
      const health = await fetch(base + "/health");
      if (health.ok) {
        const inventory = await fetch(base + "/v1/sessions", {
          headers: { authorization: "Bearer runtime-test-token" }
        });
        assert.equal(inventory.status, 200);
        return { child, inventory: await inventory.json() };
      }
    } catch (error) { lastError = error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  child.kill("SIGTERM");
  throw new Error("Runtime startup timed out: " + String(lastError ?? diagnostic));
}

async function stopWorker(child) {
  if (child.exitCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

test("Runtime process incarnation changes after a worker restart", { timeout: 30_000 }, async () => {
  const port = await freePort();
  const first = await startWorker(port);
  try {
    assert.match(first.inventory.workerInstanceId, /^[0-9a-f-]{36}$/i);
    assert.deepEqual(first.inventory.sessions, []);
  } finally {
    await stopWorker(first.child);
  }

  const second = await startWorker(port);
  try {
    assert.match(second.inventory.workerInstanceId, /^[0-9a-f-]{36}$/i);
    assert.notEqual(second.inventory.workerInstanceId, first.inventory.workerInstanceId);
  } finally {
    await stopWorker(second.child);
  }
});
