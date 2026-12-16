# Runtime health and resource monitoring

## Endpoints

- `GET /healthz` (and legacy `/health`): liveness only; success means the Runtime HTTP process is responding.
- `GET /readyz`: configuration readiness. It verifies that the required worker token is configured. Browser engines are lazy-started, so readiness does not require a Browser process to exist yet.
- `GET /v1/diagnostics/runtime`: worker-token-protected operational snapshot. Gateway exposes it only at `GET /api/lixh-browser/runtime` to an administrator authenticated by the Console session cookie.
- Gateway `/healthz` remains a lightweight Gateway process check and does not recursively depend on Browser Runtime or external network availability.

## Snapshot fields

- Process PID, Node version, start time, uptime, Node RSS, V8 heap used/total, external memory and ArrayBuffers.
- Linux cgroup v2 container memory current/limit/available, which includes the Node Runtime and its Chromium/WebKit child processes when they share the Runtime container. This is aggregate container memory, not per-browser-process attribution.
- Chromium/WebKit state (`connected`, `starting`, `stopped`) and version when connected.
- Active sessions by engine, pending creates/closes, configured session maximum and remaining slots.
- Operator-configurable alert thresholds: container memory warning/critical defaults to 80%/90%; artifact-volume free-space warning/critical defaults to 15%/8%.
- Active BrowserContexts (one per active session), active/pending tabs and active operations.
- Active trace-recording/truncated session counts and active-session retained screenshot count.
- Artifact-volume filesystem total/used/available bytes from `statfs`.

## Interpretation and limits

- BrowserContext is not a separately measurable process; per-context RSS is not reported.
- Filesystem capacity is volume-level and is not attributed exclusively to Lixh artifacts. Health requests do not walk the archive tree.
- Screenshot counters cover active sessions only; closed archive inventory is not inferred.
- `stopped` before first use is normal because engines launch on demand.
- Readiness does not probe Egress destinations. A website outage or blocked destination must not make Runtime unready.
- Outside Linux cgroup v2, aggregate container memory may be unavailable.
- Console raises advisory warnings for stale samples, active sessions whose engine is disconnected, configured memory/disk thresholds and exhausted session capacity. These are point-in-time UI alerts, not a durable alerting/notification service.
- Thresholds can be changed with `LIXH_BROWSER_HEALTH_MEMORY_WARNING_PERCENT`, `LIXH_BROWSER_HEALTH_MEMORY_CRITICAL_PERCENT`, `LIXH_BROWSER_HEALTH_ARTIFACT_FREE_WARNING_PERCENT` and `LIXH_BROWSER_HEALTH_ARTIFACT_FREE_CRITICAL_PERCENT`. Invalid percentages or inverted warning/critical pairs fail Runtime startup rather than silently accepting unsafe settings.
- These metrics complement, but do not replace, container CPU/memory limits, host monitoring or alerting.

## Access and sampling

Runtime diagnostics require the worker bearer token. Gateway rejects non-admin and OAuth principals for the Console route. The endpoint is not an MCP tool. Console samples every 10 seconds. Snapshot generation reads in-memory counters, process memory and filesystem metadata; it does not enumerate Playwright tabs, read screenshots, decompress traces or scan archived files.
