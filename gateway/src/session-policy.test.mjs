import test from "node:test";
import assert from "node:assert/strict";
import { isSessionExpired, readSessionPolicy, sessionExpiryCutoffs } from "./session-policy.mjs";
test("session policy defaults and validates configuration", () => {
  assert.deepEqual(readSessionPolicy(), { idleTtlSeconds: 1800, absoluteTtlSeconds: 28800, maxActiveSessionsPerUser: 5, cleanupIntervalSeconds: 30 });
  assert.throws(() => readSessionPolicy({ LIXH_BROWSER_SESSION_IDLE_TTL_SECONDS: "3600", LIXH_BROWSER_SESSION_ABSOLUTE_TTL_SECONDS: "1200" }), /cannot exceed absolute/);
  assert.throws(() => readSessionPolicy({ LIXH_BROWSER_MAX_ACTIVE_SESSIONS_PER_USER: "0" }), /positive integer/);
});
test("idle and absolute TTL cutoffs use the injected clock", () => {
  const policy = readSessionPolicy({ LIXH_BROWSER_SESSION_IDLE_TTL_SECONDS: "60", LIXH_BROWSER_SESSION_ABSOLUTE_TTL_SECONDS: "600" });
  const now = new Date("2026-12-15T12:00:00.000Z");
  const cutoffs = sessionExpiryCutoffs(now, policy);
  assert.equal(cutoffs.idleCutoff.toISOString(), "2026-12-15T11:59:00.000Z");
  assert.equal(cutoffs.absoluteCutoff.toISOString(), "2026-12-15T11:50:00.000Z");
  assert.equal(isSessionExpired({ createdAt: "2026-12-15T11:59:30.000Z", lastActivityAt: "2026-12-15T11:58:59.999Z" }, policy, now), true);
  assert.equal(isSessionExpired({ createdAt: "2026-12-15T11:49:59.999Z", lastActivityAt: "2026-12-15T11:59:30.000Z" }, policy, now), true);
  assert.equal(isSessionExpired({ createdAt: "2026-12-15T11:59:30.000Z", lastActivityAt: "2026-12-15T11:59:00.001Z" }, policy, now), false);
});
