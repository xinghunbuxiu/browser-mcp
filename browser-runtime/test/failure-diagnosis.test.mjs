import assert from "node:assert/strict";
import test from "node:test";
import { buildStructuredDiagnosisSummaries, diagnoseTimelineFailures } from "../dist/failure-diagnosis.js";
const base = { sequence: 7, occurredAt: "2026-12-15T10:00:00.000Z", startedAt: "2026-12-15T10:00:00.000Z", completedAt: "2026-12-15T10:00:01.000Z", tabId: "tab-a", type: "action", action: "click", url: "https://example.com/", outcome: "failed", durationMs: 1000, screenshotAvailable: false, error: "action failed" };
const diag = (eventId, type, extra = {}) => ({ eventId, occurredAt: "2026-12-15T10:00:00.500Z", tabId: "tab-a", type, ...extra });
test("zero selector matches are selector_not_found", () => { const [r] = diagnoseTimelineFailures([{ ...base, failureContext: { stage: "locate", selectorMatchCount: 0 } }], []); assert.equal(r.diagnosis.category, "selector_not_found"); assert.equal(r.diagnosis.evidence[0].id, "7"); });
test("multiple selector matches are ambiguous, not missing", () => { const [r] = diagnoseTimelineFailures([{ ...base, failureContext: { stage: "locate", selectorMatchCount: 2 } }], []); assert.equal(r.diagnosis.category, "selector_ambiguous"); });
test("visibility requires an explicit false check", () => { const [r] = diagnoseTimelineFailures([{ ...base, failureContext: { stage: "visible", elementVisible: false } }], []); assert.equal(r.diagnosis.category, "element_not_visible"); });
test("requestfailed maps to network failure with diagnostic evidence", () => { const [r] = diagnoseTimelineFailures([{ ...base, diagnosticEventIds: ["req"] }], [diag("req", "requestfailed")]); assert.equal(r.diagnosis.category, "network_failed"); assert.equal(r.diagnosis.evidence[0].id, "req"); });
test("HTTP 404/500 are not transport failures", () => { for (const status of [404, 500]) { const [r] = diagnoseTimelineFailures([{ ...base, diagnosticEventIds: ["http"] }], [diag("http", "response", { status })]); assert.equal(r.diagnosis.category, "http_response_error"); assert.notEqual(r.diagnosis.category, "network_failed"); } });
test("timeouts and uncaught page errors have separate evidence", () => { const [t] = diagnoseTimelineFailures([{ ...base, failureContext: { stage: "dispatch", errorName: "TimeoutError" } }], []); assert.equal(t.diagnosis.category, "browser_timeout"); const [p] = diagnoseTimelineFailures([{ ...base, diagnosticEventIds: ["page"] }], [diag("page", "pageerror")]); assert.equal(p.diagnosis.category, "page_error"); });
test("console.error alone and evidence-free failures remain unknown", () => { const [c] = diagnoseTimelineFailures([{ ...base, diagnosticEventIds: ["console"] }], [diag("console", "console", { level: "error" })]); const [e] = diagnoseTimelineFailures([base], []); assert.equal(c.diagnosis.category, "unknown"); assert.equal(e.diagnosis.category, "unknown"); assert.deepEqual(e.diagnosis.evidence, []); });
test("failed navigation is distinct from request transport failure", () => { const [r] = diagnoseTimelineFailures([{ ...base, type: "navigation", failureContext: { stage: "navigation", errorName: "Error" } }], []); assert.equal(r.diagnosis.category, "navigation_failed"); });

test("multiple simultaneous signals retain all evidence without claiming causality", () => {
  const [r] = diagnoseTimelineFailures([{ ...base, diagnosticEventIds: ["failed", "http", "page"] }], [
    diag("failed", "requestfailed"), diag("http", "response", { status: 503 }), diag("page", "pageerror")
  ]);
  assert.equal(r.diagnosis.category, "network_failed");
  assert.equal(r.diagnosis.confidence, "medium");
  assert.deepEqual(r.diagnosis.evidence.map(item => item.id), ["failed", "http", "page"]);
});

test("structured summaries contain only resolvable evidence references", () => {
  const [diagnosed] = diagnoseTimelineFailures([{ ...base, diagnosticEventIds: ["req", "stale"] }], [diag("req", "requestfailed")]);
  const [summary] = buildStructuredDiagnosisSummaries([diagnosed]);
  assert.equal(summary.schemaVersion, 1);
  assert.equal(summary.failureCategory, "network_failed");
  assert.equal(summary.operation.sequence, base.sequence);
  assert.deepEqual(summary.evidence.map(item => item.refId), ["7", "req"]);
  assert.ok(summary.evidence.every(item => item.refType !== "diagnostic" || diagnosed.diagnosticEventIds.includes(item.refId)));
});
test("evidence-free structured summaries are downgraded to unknown", () => {
  const [summary] = buildStructuredDiagnosisSummaries([base]);
  assert.equal(summary.failureCategory, "unknown");
  assert.equal(summary.confidence, "low");
  assert.deepEqual(summary.evidence, []);
});
test("successful operations do not produce failure summaries", () => {
  assert.deepEqual(buildStructuredDiagnosisSummaries([{ ...base, outcome: "success", error: undefined }]), []);
});
