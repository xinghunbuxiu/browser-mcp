# Browser trace archive and viewer

Lixh Browser archives an owned session when the user closes it. The archive is written to the Runtime's private artifact volume and is never sent to a third-party trace viewer.

## Archive contents

- `trace.zip`: Playwright Trace Viewer archive (DOM snapshots and source information recorded by Playwright).
- `manifest.json`: schema version, session profile and engine, creation/close timestamps, operation timeline, bounded diagnostics and screenshot index.
- `timeline.json`: standalone operation timeline.
- `step-N.png`: screenshots captured at successful navigation/history steps.

The Console's Trace Viewer displays the operation timeline, associated screenshots and captured diagnostics. The Playwright trace ZIP can be downloaded and opened locally with Playwright's Trace Viewer.

## Access control

The Gateway exposes `GET /api/lixh-browser/sessions/:sessionId/artifacts` and the corresponding named artifact route only to the authenticated owner of a session in the `closed` lifecycle state. The Gateway does not update session activity timestamps when artifacts are read. The Runtime artifact endpoints are protected by the private Worker bearer token and are not exposed through the public edge.

Artifact names are allowlisted; arbitrary paths and traversal segments are rejected. Individual artifacts larger than 50 MiB are not served. Responses use `private, no-store` and `nosniff`.

## Retention

Artifacts are stored on the Docker `worker-artifacts` volume. By default, directories are deleted 24 hours after their last modification. The Runtime checks for expired artifacts at startup and every 15 minutes. Configure the retention period with `LIXH_BROWSER_ARTIFACT_RETENTION_HOURS` (positive integer hours). Active in-memory sessions are not pruned.

## Sensitive content

A Playwright trace can contain page DOM snapshots, source snippets and network metadata. It may include sensitive content that was rendered by a site. Access is owner-only; users should download and share trace files carefully. The Console warns before download. The archive is not an immutable audit record.


## Operation-to-network correlation

Each timeline operation records its originating tab ID and start/completion timestamps. At archive time, Runtime associates diagnostics with the nearest operation on the same tab when the diagnostic occurred during the operation or within a 2-second completion grace period. A diagnostic is assigned to at most one operation. This is bounded temporal correlation, not proof of causality: background requests and overlapping page activity can still be associated with the nearest operation. The Console displays correlated request, response and error records beneath each operation.
