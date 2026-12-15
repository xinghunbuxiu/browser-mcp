# Browser archive history

The Console archive history is backed by Gateway ownership records and private Browser Runtime artifacts.

## API

- `GET /api/lixh-browser/archives?page=1&pageSize=20` lists only closed sessions owned by the authenticated user. Page size is capped at 50.
- `GET /api/lixh-browser/sessions/:sessionId/artifacts` reopens a closed session's manifest.
- `GET /api/lixh-browser/sessions/:sessionId/artifacts/:name` reads an allowlisted artifact.
- `DELETE /api/lixh-browser/archives/:sessionId` explicitly deletes the artifact directory.

Archive listing verifies that the Runtime manifest still exists and matches the requested session. Missing and expired artifacts are omitted. Retention metadata is calculated from the manifest close time and the configured artifact retention period.

## Ownership and deletion

Gateway checks the authenticated owner and requires the lifecycle state to be `closed` before listing or deleting an archive. Browser Runtime remains private behind the worker bearer token; clients cannot address it directly.

Deleting an archive removes only the Runtime artifact directory. It deliberately preserves the `browser_session_ownership` row and its closed lifecycle state so that artifact cleanup does not rewrite session history. Deletion is idempotent.

The archive is not a resumable BrowserContext. It contains an operation timeline, diagnostics, screenshots, and optionally a Playwright Trace ZIP. The trace may contain page DOM, source information, and network metadata. It is not uploaded to a third-party trace viewer, and users should treat downloaded archives as sensitive data.

The archive retention window is independent of archive viewing. Listing, opening, and downloading an archive do not extend its retention period.
