# Browser diagnostics

Lixh Browser exposes browser diagnostics separately from the user-operation timeline.

## Runtime collection

Each active page contributes the following events:

- `console`: browser console messages at log, info, warn, error or debug level.
- `pageerror`: uncaught page exceptions.
- `request`: outgoing request method and sanitized URL.
- `response`: response status, sanitized URL and elapsed time from request start.
- `requestfailed`: failed request method, sanitized URL, elapsed time and a bounded failure reason.

Every event includes an event ID, timestamp and owning tab ID. Requests from different tabs remain attributable to their source tab.

## Privacy boundary

Diagnostics deliberately do not collect request or response bodies, headers, cookies, authorization values, form values or browser storage. URLs are reduced to origin and path; query strings and fragments are omitted. Console and failure text is bounded and common credential-like key/value pairs are redacted. This is best-effort text redaction, not a guarantee that arbitrary site-generated console output can never contain sensitive data. Do not log secrets in page scripts.

## Bounds and API

- The Runtime retains at most 300 diagnostic events per active session in a ring buffer and accepts at most 60 diagnostic events per second per session; excess events in that one-second window are dropped.
- Console and network events share this bounded buffer; oldest events are evicted first.
- `GET /v1/sessions/:sessionId/diagnostics?limit=100&type=request&type=response` returns at most 300 events.
- Supported types: `console`, `pageerror`, `request`, `response`, `requestfailed`.
- The Gateway exposes the corresponding authenticated endpoint at `GET /api/lixh-browser/sessions/:sessionId/diagnostics`. It requires session ownership, an active lifecycle state and `browser.sessions.read` for OAuth clients.
- MCP exposes `lixh_browser_diagnostics` with optional `limit` and `types` filters.

The buffer is in-memory and is lost when the Runtime process or session closes. It is diagnostic telemetry, not an audit log or durable network archive.
