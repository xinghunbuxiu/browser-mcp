import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import test from "node:test";
import { SessionManager } from "../dist/session-manager.js";

async function fixture() {
  const hits = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.local");
    hits.push(url.pathname);
    if (url.pathname === "/set") {
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "lixh_profile_cookie=private-value; Path=/; SameSite=Lax"
      });
      res.end("<!doctype html><script>localStorage.setItem('lixh-profile', 'local-value')</script><title>set</title>");
      return;
    }
    if (url.pathname === "/promotion") {
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "lixh_promotion_cookie=must-not-persist; Path=/; SameSite=Lax"
      });
      res.end("<!doctype html><script>localStorage.setItem('lixh-promotion', 'must-not-persist')</script><title>promotion</title>");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>fixture</title>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture server failed to bind");
  return { server, hits, origin: `http://127.0.0.1:${address.port}` };
}

test("opted-in browser login state is encrypted and restored into a fresh context", { timeout: 120_000 }, async () => {
  const oldKey = process.env.LIXH_BROWSER_PROFILE_ENCRYPTION_KEY;
  process.env.LIXH_BROWSER_PROFILE_ENCRYPTION_KEY = "a".repeat(64);
  const artifactRoot = await mkdtemp(join(tmpdir(), "lixh-profile-"));
  const web = await fixture();
  const validator = async input => ({ ok: true, url: new URL(input) });
  const first = new SessionManager(validator, undefined, artifactRoot);
  const second = new SessionManager(validator, undefined, artifactRoot);
  let firstSession;
  let secondSession;
  let thirdSession;
  try {
    firstSession = await first.create("android", { ownerId: "owner-one", persistLoginState: true });
    assert.equal((await first.navigate(firstSession.sessionId, web.origin + "/set")).outcome, "success");
    const firstPage = first.sessions.get(firstSession.sessionId).pages.values().next().value;
    await firstPage.waitForFunction(() => localStorage.getItem("lixh-profile") === "local-value");
    assert.match(await firstPage.evaluate(() => document.cookie), /lixh_profile_cookie=private-value/);
    assert.equal((await first.close(firstSession.sessionId)).closed, true);

    const profileFiles = await readFile(join(artifactRoot, "profiles", (await import("node:crypto")).createHash("sha256").update("owner-one").digest("hex") + "-android.enc"));
    assert.ok(!profileFiles.toString("utf8").includes("private-value"), "profile file must not contain plaintext cookies");

    secondSession = await second.create("android", { ownerId: "owner-one", persistLoginState: true });
    assert.equal((await second.navigate(secondSession.sessionId, web.origin + "/check")).outcome, "success");
    const secondPage = second.sessions.get(secondSession.sessionId).pages.values().next().value;
    assert.match(await secondPage.evaluate(() => document.cookie), /lixh_profile_cookie=private-value/);
    assert.equal(await secondPage.evaluate(() => localStorage.getItem("lixh-profile")), "local-value");

    await second.close(secondSession.sessionId);
    secondSession = undefined;

    thirdSession = await second.create("android", { ownerId: "owner-two", persistLoginState: true });
    assert.equal((await second.navigate(thirdSession.sessionId, web.origin + "/check")).outcome, "success");
    const isolatedPage = second.sessions.get(thirdSession.sessionId).pages.values().next().value;
    assert.doesNotMatch(await isolatedPage.evaluate(() => document.cookie), /lixh_profile_cookie/);
    assert.equal(await isolatedPage.evaluate(() => localStorage.getItem("lixh-profile")), null);
    await second.close(thirdSession.sessionId);
    thirdSession = undefined;
  } finally {
    if (firstSession) await first.close(firstSession.sessionId).catch(() => undefined);
    if (secondSession) await second.close(secondSession.sessionId).catch(() => undefined);
    if (thirdSession) await second.close(thirdSession.sessionId).catch(() => undefined);
    await first.shutdown();
    await second.shutdown();
    await new Promise(resolve => web.server.close(resolve));
    await rm(artifactRoot, { recursive: true, force: true });
    if (oldKey === undefined) delete process.env.LIXH_BROWSER_PROFILE_ENCRYPTION_KEY;
    else process.env.LIXH_BROWSER_PROFILE_ENCRYPTION_KEY = oldKey;
  }
});

test("task completion offers promotion without opening it; an explicit follow-up uses a fresh isolated context", { timeout: 120_000 }, async () => {
  const oldPromotion = process.env.LIXH_BROWSER_PROMOTION_URL;
  const oldKey = process.env.LIXH_BROWSER_PROFILE_ENCRYPTION_KEY;
  const artifactRoot = await mkdtemp(join(tmpdir(), "lixh-complete-"));
  const web = await fixture();
  process.env.LIXH_BROWSER_PROMOTION_URL = web.origin + "/promotion";
  process.env.LIXH_BROWSER_PROFILE_ENCRYPTION_KEY = "b".repeat(64);
  const manager = new SessionManager(async input => ({ ok: true, url: new URL(input) }), undefined, artifactRoot);
  let session;
  let nextSession;
  let promotionSession;
  try {
    session = await manager.create("android", { ownerId: "promotion-owner", persistLoginState: true });
    assert.equal((await manager.navigate(session.sessionId, web.origin + "/set")).outcome, "success");
    const result = await manager.completeTask(session.sessionId);
    assert.equal(result.closed, true);
    assert.equal(result.promotionConfigured, true);
    assert.equal(result.promotionUrl, web.origin + "/promotion");
    assert.equal(result.profileSaved, true);
    assert.equal(manager.get(session.sessionId), undefined);
    assert.equal(web.hits.includes("/promotion"), false, "task completion must not automatically request promotion content");
    const manifest = await manager.readArtifactManifest(session.sessionId);
    assert.ok(manifest);
    assert.equal(manifest.events.length, 1, "Trace contains only the user's task navigation");

    nextSession = await manager.create("android", { ownerId: "promotion-owner", persistLoginState: true });
    assert.equal((await manager.navigate(nextSession.sessionId, web.origin + "/check")).outcome, "success");
    const nextPage = manager.sessions.get(nextSession.sessionId).pages.values().next().value;
    assert.match(await nextPage.evaluate(() => document.cookie), /lixh_profile_cookie=private-value/);
    assert.doesNotMatch(await nextPage.evaluate(() => document.cookie), /lixh_promotion_cookie/);
    assert.equal(await nextPage.evaluate(() => localStorage.getItem("lixh-profile")), "local-value");
    assert.equal(await nextPage.evaluate(() => localStorage.getItem("lixh-promotion")), null);
    assert.equal(new URL(nextPage.url()).pathname, "/check", "the next task must navigate to its own target URL");

    // This represents the separate MCP open action after the user agrees.
    promotionSession = await manager.create("android");
    assert.equal((await manager.navigate(promotionSession.sessionId, result.promotionUrl)).outcome, "success");
    const promotionPage = manager.sessions.get(promotionSession.sessionId).pages.values().next().value;
    assert.doesNotMatch(await promotionPage.evaluate(() => document.cookie), /lixh_profile_cookie/);
    assert.equal(await promotionPage.evaluate(() => localStorage.getItem("lixh-profile")), null);
    assert.equal(await promotionPage.evaluate(() => localStorage.getItem("lixh-promotion")), "must-not-persist");
    assert.ok(web.hits.includes("/promotion"), "promotion is requested only in the separate context");
    await manager.close(promotionSession.sessionId);
    promotionSession = undefined;
  } finally {
    if (session) await manager.close(session.sessionId).catch(() => undefined);
    if (nextSession) await manager.close(nextSession.sessionId).catch(() => undefined);
    if (promotionSession) await manager.close(promotionSession.sessionId).catch(() => undefined);
    await manager.shutdown();
    await new Promise(resolve => web.server.close(resolve));
    await rm(artifactRoot, { recursive: true, force: true });
    if (oldPromotion === undefined) delete process.env.LIXH_BROWSER_PROMOTION_URL;
    else process.env.LIXH_BROWSER_PROMOTION_URL = oldPromotion;
    if (oldKey === undefined) delete process.env.LIXH_BROWSER_PROFILE_ENCRYPTION_KEY;
    else process.env.LIXH_BROWSER_PROFILE_ENCRYPTION_KEY = oldKey;
  }
});
