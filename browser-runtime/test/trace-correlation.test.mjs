import assert from "node:assert/strict";
import test from "node:test";
import { correlateTimelineDiagnostics } from "../dist/session-manager.js";

test("diagnostics correlate to the nearest operation on the same tab", () => {
  const events = [
    { sequence: 1, occurredAt: "2026-12-15T10:00:00.000Z", startedAt: "2026-12-15T10:00:00.000Z", completedAt: "2026-12-15T10:00:01.000Z", tabId: "tab-a", type: "navigation", url: "https://example.com", outcome: "success", durationMs: 1000, screenshotAvailable: true },
    { sequence: 2, occurredAt: "2026-12-15T10:00:02.000Z", startedAt: "2026-12-15T10:00:02.000Z", completedAt: "2026-12-15T10:00:02.500Z", tabId: "tab-a", type: "action", action: "click", url: "https://example.com", outcome: "success", durationMs: 500, screenshotAvailable: false }
  ];
  const diagnostics = [
    { eventId: "request-1", occurredAt: "2026-12-15T10:00:00.300Z", tabId: "tab-a", type: "request" },
    { eventId: "response-1", occurredAt: "2026-12-15T10:00:01.400Z", tabId: "tab-a", type: "response" },
    { eventId: "request-2", occurredAt: "2026-12-15T10:00:02.200Z", tabId: "tab-a", type: "request" },
    { eventId: "other-tab", occurredAt: "2026-12-15T10:00:00.300Z", tabId: "tab-b", type: "request" },
    { eventId: "outside-window", occurredAt: "2026-12-15T10:00:05.000Z", tabId: "tab-a", type: "request" }
  ];

  const correlated = correlateTimelineDiagnostics(events, diagnostics);
  assert.deepEqual(correlated[0].diagnosticEventIds, ["request-1", "response-1"]);
  assert.deepEqual(correlated[1].diagnosticEventIds, ["request-2"]);
  assert.equal(correlated.reduce((total, event) => total + event.diagnosticEventIds.length, 0), 3,
    "a diagnostic must be assigned at most once");
});

test("diagnostics may correlate during the configured completion grace period", () => {
  const event = {
    sequence: 1, occurredAt: "2026-12-15T10:00:00.000Z",
    startedAt: "2026-12-15T10:00:00.000Z", completedAt: "2026-12-15T10:00:01.000Z",
    tabId: "tab-a", type: "navigation", url: "https://example.com",
    outcome: "success", durationMs: 1000, screenshotAvailable: true
  };
  const withinGrace = { eventId: "late-response", occurredAt: "2026-12-15T10:00:02.500Z", tabId: "tab-a", type: "response" };
  const outsideGrace = { eventId: "too-late", occurredAt: "2026-12-15T10:00:03.001Z", tabId: "tab-a", type: "response" };
  const [correlated] = correlateTimelineDiagnostics([event], [withinGrace, outsideGrace], 1_500);
  assert.deepEqual(correlated.diagnosticEventIds, ["late-response"]);
});
