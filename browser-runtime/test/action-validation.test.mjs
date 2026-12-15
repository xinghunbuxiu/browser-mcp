import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "../dist/session-manager.js";

test("structured actions reject arbitrary code and non-CSS selectors", { timeout: 120_000 }, async () => {
  const manager = new SessionManager();
  let session;
  try {
    session = await manager.create("android");
    await assert.rejects(manager.executeAction(session.sessionId, { type: "evaluate", code: "alert(1)" }), /unsupported action/);
    await assert.rejects(manager.executeAction(session.sessionId, { type: "click", selector: "xpath=//button" }), /invalid CSS selector/);
    await assert.rejects(manager.executeAction(session.sessionId, { type: "fill", selector: "#email", value: "secret", extra: true }), /unexpected action field/);
    await assert.rejects(manager.executeAction(session.sessionId, { type: "fill", selector: "#email", value: "x".repeat(2049) }), /at most 2048/);
    assert.deepEqual(manager.listEvents(session.sessionId), []);
  } finally {
    if (session) await manager.close(session.sessionId);
    await manager.shutdown();
  }
});

test("structured actions return not found for an unknown session", async () => {
  const manager = new SessionManager();
  try {
    await assert.rejects(manager.executeAction("00000000-0000-4000-8000-000000000000", { type: "click", selector: "button" }), /session not found/);
  } finally {
    await manager.shutdown();
  }
});
