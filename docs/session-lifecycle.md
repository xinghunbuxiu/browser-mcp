# Browser session lifecycle

## Scope

A browser session has two separate kinds of state:

- **Ownership state** is durable PostgreSQL data: which user owns the session, its selected device profile, creation time, lifecycle status and timestamps.
- **Execution state** is the live Playwright process state: Browser, BrowserContext, pages, active tab, trace recorder and in-memory event history.

Persisting ownership does not persist execution state. A process restart destroys the latter. The system must never infer that a browser context can be reconstructed merely because its ownership row still exists.

## Lifecycle states

| State | Meaning | User-visible behavior |
|---|---|---|
| `active` | Runtime inventory confirms the session exists in the current worker process | Controls and screenshots are enabled |
| `lost` | The owning Runtime no longer reports the session, or the worker process incarnation changed | Keep the record visible for diagnosis; disable browser controls; explain that the live context was lost |
| `closed` | The user explicitly closed the session, or an administrator closed it as part of account deactivation | Keep only as historical metadata according to retention policy |
| `expired` | Gateway lifecycle policy ended the session after its absolute or idle lifetime | Controls are disabled; cleanup is expected |

A missing session is not the same as an explicit user close. Do not write `closed` when reconciliation discovers a missing Runtime context.

## Runtime incarnation

Each Browser Runtime process must expose a cryptographically random process-incarnation identifier from its authenticated internal API. It is generated once at process startup and is not persisted across restarts.

Every newly created session is associated with that incarnation. Gateway reconciliation compares the persisted incarnation and session ID with the authenticated Runtime inventory. A mismatch or missing session transitions an `active` record to `lost`.

The incarnation identifier is operational metadata, not an authentication credential. Gateway-to-Runtime authentication remains mandatory.

## Recovery contract

The first implementation does **not** restore a BrowserContext after Runtime restart.

- A lost context cannot be represented as active.
- A replacement session receives a new session ID and starts with a clean context.
- Cookies and local storage are not restored implicitly. The implemented opt-in profile feature restores Playwright storage state only when the session is created with `persist_login_state: true` and the Runtime has a valid encryption key.
- Saved state is AES-256-GCM encrypted and scoped to the Gateway-derived owner and device profile. It does not restore a live BrowserContext, tabs, current URL or page history.

## Reconciliation and concurrency

- Only a successful authenticated Runtime inventory may reconcile sessions. Network errors, timeouts and non-200 responses must not mark sessions lost.
- Reconciliation updates only records currently marked active.
- Explicit close is idempotent and transitions active/lost/expired records to closed only when the user or administrator requested closure.
- A Runtime 404 for a known session is evidence that its execution state is gone; it transitions active to lost, not closed.
- Ownership checks for browser operations must require both the requesting user and lifecycle state `active`.
- Reconciliation and user operations must use conditional updates so concurrent requests cannot resurrect a lost or closed session.
- Worker inventory must not expose sessions belonging to another user through the Gateway API.

## TTL and capacity policy

TTL values are configuration, not scattered constants:

- Idle TTL: based on last successful user activity.
- Absolute TTL: hard upper bound regardless of activity.
- Per-user active-session limit and per-worker capacity are independently enforced.
- Expiration must close live Runtime contexts where reachable, mark the durable record `expired`, and release capacity.
- A worker restart naturally releases its process resources; Gateway still records the corresponding sessions as `lost`.

## Required tests

1. Runtime process restart changes the incarnation identifier.
2. Gateway inventory reconciliation marks missing active sessions `lost`.
3. Runtime inventory failure leaves all durable lifecycle states unchanged.
4. Lost sessions remain visible but all navigation, actions, tab and screenshot endpoints reject them.
5. An explicit close transitions a session to `closed`; reconciliation never converts a missing session to `closed`.
6. A duplicate or delayed inventory response cannot move `lost`, `closed` or `expired` back to `active`.
7. User A cannot read, control, close or infer the existence of User B's sessions.
8. Idle and absolute TTL expiration are tested with an injected clock, not wall-clock sleeps.

## Implementation status

Implemented:

- Runtime generates a fresh UUID process incarnation at startup and returns it with authenticated session inventory and session creation responses.
- Gateway persists lifecycle state, worker incarnation, activity timestamps and cleanup retry timestamps.
- Existing open records are migrated to `lost`, because their live Runtime ownership cannot be proven during upgrade.
- Successful inventory reconciliation marks sessions `lost` when the process incarnation changes or the session is absent; inventory failures do not mutate durable state.
- Lost sessions remain visible in the Gateway session list, but browser operation endpoints require `active`.
- Runtime 404 responses for a missing session transition it to `lost`; explicit user/admin closure transitions it to `closed`.
- Successful browser operations and screenshots refresh `last_activity_at`.
- Gateway enforces configurable idle and absolute TTLs. Expired rows are atomically claimed before Runtime cleanup; transient cleanup failures are retried.
- Gateway serializes session creation per user with a PostgreSQL advisory transaction lock and enforces a configurable active-session limit.
- Runtime inventory reconciliation, session creation, explicit session close, and the active-to-expired TTL transition share a global PostgreSQL advisory transaction lock. Expired Runtime cleanup runs after releasing that lock, using durable cleanup claims and retry timestamps.
- Runtime active-session and per-session tab capacities are configurable through environment variables.
- Console startup restores only an `active` session and explains when a prior session was lost.

Not implemented yet:

- Multi-worker routing and per-worker session reconciliation. The current deployment contract remains one configured Runtime endpoint.
- Automatic BrowserContext recovery. A Runtime restart still loses all live contexts, pages and tabs.
- Profile import/export, key rotation workflows and account-deletion cleanup for stored profiles.
- A Console history view for closed/expired/lost sessions beyond the startup notice.
The lifecycle implementation remains a loss-detection and resource-expiry baseline. Opt-in login-state persistence is a separate encrypted profile feature; it does not provide BrowserContext recovery or a production-readiness claim.


## Unexpected Runtime browser loss

The Runtime treats an externally closed BrowserContext or a disconnected shared Browser process as loss of execution state, not a successful user close.

- A BrowserContext `close` event triggers session finalization unless SessionManager initiated the close.
- A Browser `disconnected` event finalizes every session owned by that Browser and removes the dead Browser promise so a later session can launch a fresh process.
- Lost execution sessions are removed from Runtime inventory immediately; Gateway reconciliation then records them as `lost`.
- Runtime attempts to persist the available timeline and diagnostics. A Playwright trace is not promised after the Browser process has disconnected or the context has already closed.
- Finalization waits for operations already admitted by SessionManager before writing the archive.


## Active-session screenshot retention

Timeline screenshots are bounded while a BrowserContext is still active. The Runtime retains at most 100 step screenshots per session by default; the limit is injectable for tests. When the limit is exceeded, the oldest image is deleted and its timeline event is updated to `screenshotAvailable: false`. The closed-session manifest lists only screenshot files that remain on disk.

This limit applies to explicit step screenshots. It does not impose a size limit on the Playwright trace ZIP; trace-size budgeting and rotation remain separate operational work.
