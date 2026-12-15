import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "../dist/session-manager.js";

test("session navigation rejects private destinations before browser navigation", { timeout: 120_000 }, async () => {
  const manager = new SessionManager();
  let session;
  try {
    session = await manager.create("android");
    await assert.rejects(
      manager.navigate(session.sessionId, "https://127.0.0.1/admin"),
      /non-public IP/
    );
    assert.deepEqual(manager.listEvents(session.sessionId), []);
  } finally {
    if (session) await manager.close(session.sessionId);
    await manager.shutdown();
  }
});

test("session navigation rejects non-HTTPS destinations", { timeout: 120_000 }, async () => {
  const manager = new SessionManager();
  let session;
  try {
    session = await manager.create("iphone");
    await assert.rejects(
      manager.navigate(session.sessionId, "http://example.com/"),
      /only HTTPS/
    );
  } finally {
    if (session) await manager.close(session.sessionId);
    await manager.shutdown();
  }
});
