# Browser trace archive and viewer

Lixh Browser archives an owned session when the user closes it. The archive is written to the Runtime's private artifact volume and is never sent to a third-party trace viewer.

## Archive contents

- `trace.zip`: Playwright Trace Viewer archive (DOM snapshots and source information recorded by Playwright).
- `manifest.json`: schema version, session profile and engine, creation/close timestamps, operation timeline, bounded diagnostics and screenshot index.
- `timeline.json`: standalone operation timeline.
- `step-N.png`: screenshots captured at successful navigation/history steps.

The Console's Trace Viewer displays the operation timeline, associated screenshots and captured diagnostics. The Playwright trace ZIP can be downloaded and opened locally with Playwright's Trace Viewer. Structured diagnosis cards are shown only when their schema version, operation sequence/tab, and evidence references resolve against the same manifest; malformed or orphaned summaries are omitted.

## Access control

The Gateway exposes `GET /api/lixh-browser/sessions/:sessionId/artifacts` and the corresponding named artifact route only to the authenticated owner of a session in the `closed` lifecycle state. The Gateway does not update session activity timestamps when artifacts are read. The Runtime artifact endpoints are protected by the private Worker bearer token and are not exposed through the public edge.

Artifact names are allowlisted; arbitrary paths and traversal segments are rejected. Individual artifacts larger than 50 MiB are not served. Responses use `private, no-store` and `nosniff`.

## Retention

Artifacts are stored on the Docker `worker-artifacts` volume. By default, directories are deleted 24 hours after their last modification. The Runtime checks for expired artifacts at startup and every 15 minutes. Configure the retention period with `LIXH_BROWSER_ARTIFACT_RETENTION_HOURS` (positive integer hours). Active in-memory sessions are not pruned.

## Sensitive content

A Playwright trace can contain page DOM snapshots, source snippets and network metadata. It may include sensitive content that was rendered by a site. Access is owner-only; users should download and share trace files carefully. The Console warns before download. The archive is not an immutable audit record.


## Operation-to-network correlation

Each timeline operation records its originating tab ID and start/completion timestamps. At archive time, Runtime associates diagnostics with the nearest operation on the same tab when the diagnostic occurred during the operation or within a 2-second completion grace period. A diagnostic is assigned to at most one operation. This is bounded temporal correlation, not proof of causality: background requests and overlapping page activity can still be associated with the nearest operation. The Console displays correlated request, response and error records beneath each operation.

## Structured failure diagnosis

When a session is archived, failed operations receive a heuristic diagnosis alongside the original operation and diagnostic records. The diagnosis references operation sequence numbers and diagnostic event IDs; it does not replace the source evidence. Categories distinguish selector absence/ambiguity, visibility, navigation, browser timeout, request transport failure, HTTP error responses and uncaught page errors. An HTTP 4xx/5xx response is not classified as a network transport failure.

The classifier is deliberately conservative: selector absence requires an observed zero-match count, invisibility requires an explicit visibility check, and network failure requires a browser requestfailed event. Console error messages alone are not treated as proof that an operation failed. Unclassified failures remain unknown. Confidence describes evidence strength, not statistical probability. Diagnoses are informational only; they never trigger retries or page mutations.


## Network waterfall

Network diagnostics now carry a random per-request correlation ID shared by the request-start and terminal response/request-failure records. The Console pairs those records to render a relative-time waterfall, including unfinished requests when no terminal event was captured. Older archives without request IDs remain readable: terminal events are positioned using their recorded duration when available. The waterfall shows sanitized origin/path URLs only (query strings and fragments are removed), method, HTTP status or transport failure, and elapsed time. It does not collect request or response bodies, cookies, or headers. Rows are ordered by observed start time; overlap is expected and does not establish causality.


## Machine-readable diagnosis summaries

Manifest schema version 1 includes a `diagnosisSummaries` array for failed operations. Each entry carries a stable schema version, operation sequence/tab/time references, a concise category label, heuristic confidence, and evidence references. Diagnostic references are retained only when their IDs are present in that operation's correlated diagnostic ID list; operation evidence must refer to that operation's sequence. If no verifiable evidence remains, the summary is downgraded to `unknown` with low confidence. These summaries are derived locally from captured evidence; no model API or third-party service is called. Consumers must resolve references against the manifest's `events` and `diagnostics` arrays and must not interpret temporal association as causation.


结构化诊断摘要中的诊断证据会解析到同一归档内的原始诊断事件。控制台仅展示事件类型、时间、HTTP 状态、方法、级别和耗时等有限元数据，不在证据卡片中复制原始 URL、消息、请求头或请求体；“定位原始事件”会跳转到诊断列表对应记录。摘要证据引用无法解析时不提供跳转。此限制只针对结构化证据卡片，不改变原始诊断列表已有的展示与筛选行为。


## Trace size budget

Playwright tracing is bounded per session. By default, Runtime records the first 100 timeline operations, then stops the Playwright trace and continues normal browser control and bounded timeline/diagnostic capture. The archive manifest sets `traceTruncated: true` when this operation budget is reached. Configure the operation budget with `LIXH_BROWSER_TRACE_MAX_EVENTS` (positive integer; default 100).

Trace ZIPs larger than 50 MiB are discarded rather than retained as an artifact that the Gateway cannot serve. In that case `traceAvailable` is false and `traceTruncated` is true. Timeline events, diagnostics and retained screenshots remain available independently of the Playwright trace.

This is an operation-count and final-size bound, not a hard real-time disk quota while a trace is being recorded. A single unusually large page snapshot can temporarily exceed the final archive budget before the trace is stopped.
