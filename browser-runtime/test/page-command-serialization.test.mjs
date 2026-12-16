import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import test from "node:test";
import { SessionManager } from "../dist/session-manager.js";

test("same-session navigation commands are serialized on the active page", { timeout: 120_000 }, async () => {
  let slowStarted;
  const slowRequestStarted = new Promise(resolve => { slowStarted = resolve; });
  let releaseSlow;
  const slowResponseGate = new Promise(resolve => { releaseSlow = resolve; });
  let fastRequestCount = 0;
  const server = createServer(async (req, res) => {
    if (req.url === "/slow") {
      slowStarted();
      await slowResponseGate;
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>slow page</title><p>slow</p>");
      return;
    }
    if (req.url === "/fast") {
      fastRequestCount += 1;
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>fast page</title><p>fast</p>");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind");
  const artifactRoot = await mkdtemp(join(tmpdir(), "lixh-page-command-queue-"));
  const manager = new SessionManager(
    async input => ({ ok: true, url: new URL(input) }),
    undefined,
    artifactRoot
  );
  let session;
  try {
    session = await manager.create("android");
    const slowNavigation = manager.navigate(session.sessionId, `http://127.0.0.1:${address.port}/slow`);
    await slowRequestStarted;
    const fastNavigation = manager.navigate(session.sessionId, `http://127.0.0.1:${address.port}/fast`);

    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(fastRequestCount, 0,
      "a second navigation must not overtake an in-flight navigation on the same active page");

    releaseSlow();
    const [slowResult, fastResult] = await Promise.all([slowNavigation, fastNavigation]);
    assert.equal(slowResult.outcome, "success");
    assert.equal(fastResult.outcome, "success");
    assert.equal(fastRequestCount, 1);
    const tabs = await manager.listTabs(session.sessionId);
    assert.equal(tabs.length, 1);
    assert.equal(tabs[0].url, `http://127.0.0.1:${address.port}/fast`);
  } finally {
    releaseSlow();
    if (session) await manager.close(session.sessionId);
    await manager.shutdown();
    await new Promise(resolve => server.close(resolve));
    await rm(artifactRoot, { recursive: true, force: true });
  }
});
