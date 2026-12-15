import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import test from "node:test";
import { SessionManager } from "../dist/session-manager.js";

test("closing a session drains an in-flight navigation before stopping its trace", { timeout: 120_000 }, async () => {
  let signalRequest;
  const requestStarted = new Promise(resolve => { signalRequest = resolve; });
  let releaseResponse;
  const responseGate = new Promise(resolve => { releaseResponse = resolve; });
  const server = createServer(async (_req, res) => {
    signalRequest();
    await responseGate;
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>drain probe</title><p>completed</p>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind");
  const artifactRoot = await mkdtemp(join(tmpdir(), "lixh-session-drain-"));
  const manager = new SessionManager(
    async input => ({ ok: true, url: new URL(input) }),
    undefined,
    artifactRoot
  );
  try {
    const session = await manager.create("android");
    assert.equal(await manager.deleteArtifacts(session.sessionId), false,
      "artifact deletion must refuse an active BrowserContext");
    const tabCreates = await Promise.allSettled(
      Array.from({ length: 8 }, () => manager.createTab(session.sessionId))
    );
    assert.equal(tabCreates.filter(result => result.status === "fulfilled").length, 4,
      "concurrent tab creation must reserve capacity before awaiting Playwright");
    assert.equal((await manager.listTabs(session.sessionId)).length, 5,
      "a session must never exceed its configured tab capacity");

    const navigation = manager.navigate(session.sessionId, `http://127.0.0.1:${address.port}/slow`);
    await requestStarted;

    let closeFinished = false;
    const closing = manager.close(session.sessionId).then(result => {
      closeFinished = true;
      return result;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closeFinished, false, "close must wait while an operation owns the BrowserContext");

    releaseResponse();
    const event = await navigation;
    assert.equal(event.outcome, "success");
    const result = await closing;
    assert.equal(result.closed, true);
    assert.equal(manager.get(session.sessionId), undefined);
    const manifest = await manager.readArtifactManifest(session.sessionId);
    assert.ok(manifest, "closed sessions must persist an artifact manifest");
    assert.equal(manifest.sessionId, session.sessionId);
    assert.equal(manifest.traceAvailable, true);
    assert.equal(manifest.events.length, 1);
    assert.equal(manifest.events[0].outcome, "success");
    assert.ok(manifest.events[0].tabId);
    assert.ok(manifest.events[0].startedAt);
    assert.ok(manifest.events[0].completedAt);
    assert.ok(Date.parse(manifest.events[0].completedAt) >= Date.parse(manifest.events[0].startedAt));
    const correlatedDiagnostics = manifest.diagnostics.filter(item => manifest.events[0].diagnosticEventIds.includes(item.eventId));
    assert.ok(correlatedDiagnostics.some(item => item.type === "request"), "navigation should correlate its network request");
    assert.ok(correlatedDiagnostics.some(item => item.type === "response"), "navigation should correlate its network response");

    assert.equal(manifest.screenshots.length, 1);
    const trace = await manager.readArtifact(session.sessionId, "trace.zip");
    assert.ok(trace, "the trace ZIP must be readable after the BrowserContext closes");
    assert.equal(trace.contentType, "application/zip");
    assert.equal(trace.data.subarray(0, 2).toString("ascii"), "PK");
    const timeline = await manager.readArtifact(session.sessionId, "timeline.json");
    assert.ok(timeline);
    assert.equal(JSON.parse(timeline.data.toString("utf8")).events.length, 1);
    assert.equal(await manager.readArtifact(session.sessionId, "../trace.zip"), undefined);
    assert.equal(await manager.readArtifact(session.sessionId, "step-999999.png"), undefined);
    assert.equal(await manager.pruneArtifacts(Date.now() + 25 * 60 * 60 * 1000), 1,
      "archived artifacts must be removed after the configured retention window");
    assert.equal(await manager.readArtifactManifest(session.sessionId), undefined);
    const deletableSession = await manager.create("android");
    const deletableClose = await manager.close(deletableSession.sessionId);
    assert.equal(deletableClose.closed, true);
    assert.ok(await manager.readArtifactManifest(deletableSession.sessionId));
    assert.equal(await manager.deleteArtifacts(deletableSession.sessionId), true,
      "an explicitly deleted archive must remove its artifact directory");
    assert.equal(await manager.readArtifactManifest(deletableSession.sessionId), undefined);

  } finally {
    releaseResponse();
    await manager.shutdown();
    await new Promise(resolve => server.close(resolve));
    await rm(artifactRoot, { recursive: true, force: true });
  }
});
