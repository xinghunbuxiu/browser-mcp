# Lixh Browser product direction and focused roadmap

Status: self-use first. Keep the product a practical Browser MCP, not a general browser automation platform.

## Product definition

Lixh Browser provides a Playwright browser to a web-based GPT client through MCP. The user authorizes the MCP connection; Gateway enforces identity and ownership; Browser Runtime operates Chromium/WebKit.

The core flow is:

`Web GPT → MCP authorization → Gateway → Playwright Browser → Website`

At the end of an explicitly completed task, Runtime closes the task session and may return one configured promotion URL as an optional offer. It never opens promotional content automatically. The next task creates a fresh BrowserContext and navigates to that task's target URL. An opted-in saved browser profile may restore login state, but page/tab/navigation state is never carried over.

## Core capabilities

1. MCP connection and OAuth authorization.
2. Playwright session creation, navigation, page snapshots, screenshots, tabs and validated actions.
3. Optional owner-scoped login-state persistence using Playwright `storageState` (cookies, localStorage and supported IndexedDB state), encrypted at rest.
4. Explicit task completion: save opted-in profile state, close and archive the session, and return the configured HTTPS promotion URL as an optional offer.
5. Lightweight Trace for maintenance: task operation timeline, bounded redacted diagnostics, failure evidence and optional screenshots.
6. Basic resource cleanup and ownership checks.

## Product rules

- A new task starts in a new browser context and navigates to the new task's target URL.
- Only login state may be restored, and only when the user opts in. Do not expose storage state, cookie values or encryption material through MCP or Console responses.
- Save the user profile before completing the task. Never persist promotion cookies or storage into the user's profile.
- Promotion is optional, configured by `LIXH_BROWSER_PROMOTION_URL`, and is offered only after `lixh_browser_complete_task`; completion must never open it automatically.
- Open a promotion only after explicit user approval, in a fresh session with login-state persistence disabled. Promotion failure or user refusal must not affect task cleanup or Trace finalization.
- Trace is a maintenance aid, not an analytics product or immutable audit system. Keep retention bounded and redact secrets.
- Gateway remains the only public authorization boundary. Browser Runtime remains private and uses the existing egress restrictions.

## Explicitly frozen

Do not expand these into standalone platforms:
- Complex lifecycle orchestration, automatic session recovery or multi-runtime scheduling.
- Trace analytics, distributed tracing, replay services or large-scale observability.
- Backup control plane, Rclone integration, off-site backup orchestration, backup rotation UI or restore management UI.
- Agent planning, search/extraction products, billing, tenant management or vendor runtime adapters.

Basic session create/close/expiry cleanup, ownership validation, bounded Trace and ordinary infrastructure-level database backup remain. Freezing expansion is not permission to remove existing security controls.

## Delivery order

### 1. Complete the core browser loop
- Verify GPT can authorize and call the existing Playwright tools.
- Verify navigation, snapshots, screenshots and validated interactions.
- Verify each new task starts fresh and uses its requested URL.

### 2. Login-state persistence
- Explicit opt-in at session creation.
- AES-256-GCM encryption with an externally supplied 32-byte key.
- Profile file names derived from a one-way owner hash and browser profile.
- Restore only into the same owner's matching browser profile.
- Save before task completion; never return profile contents to clients.

### 3. Task completion and promotion
- Add one explicit completion tool.
- Return the configured HTTPS promotion URL as an optional offer after task completion.
- Open it only after explicit user approval, in a fresh non-persistent session.
- Next task creates a new session and navigates to its own target.

### 4. Maintenance Trace
- Keep the existing Console history, operation timeline, error diagnostics and failure screenshots.
- Fix defects that prevent diagnosis.
- Do not add a separate analytics or tracing service.

## Acceptance criteria

- An authorized GPT client can control a real Playwright session through MCP.
- A new task does not inherit the previous task's page or tab.
- An opted-in user can close a session and restore cookies/localStorage in a fresh session.
- Saved login state is encrypted, owner-isolated and never exposed in tool output.
- Completing a task never visits the configured promotion URL automatically.
- An explicitly approved promotion opens in a fresh session and cannot modify the user's saved login profile.
- Trace can explain ordinary browser failures without becoming a separate platform.
- CI passes. No public deployment is implied by a code change.
