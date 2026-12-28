# Lixh Browser product direction and staged roadmap

Status: self-use first; preserve a path to commercialization without implementing commercial operations prematurely.

## Product decision

Lixh Browser is currently a personal browser execution platform for use by its owner. The immediate success criterion is that the owner can reliably connect an AI client, create an isolated browser session, navigate real websites, understand pages, perform validated actions, inspect failures and close/archive sessions.

Commercialization is a possible future direction, not a current delivery requirement.

## Product scope boundary

Lixh Browser is the Browser MCP product: a secure, reliable browser execution service exposed through MCP and its operator Console. Autonomous Agent behavior, natural-language goal orchestration, web search and standalone content-extraction products are not part of the current product scope. Do not redirect core development toward building an Agent platform; prioritize browser sessions, navigation, page understanding, validated interaction, profiles, diagnostics, security and operations.

## Product principles

1. Self-use first: prioritize the owner's real workflows and operational reliability.
2. Keep component boundaries: MCP is protocol adaptation; Gateway is identity/policy; Runtime owns browser processes; Egress owns outbound policy; Console is the operator interface.
3. Preserve security boundaries from the beginning: OAuth, scopes, owner checks, lifecycle validation and restricted egress remain mandatory even for one user.
4. Do not build premature SaaS features: no billing, plans, tenant administration, vendor runtime adapters or public signup in the current phase.
5. Keep future extension possible: avoid hard-coded single-user assumptions in core ownership and authorization models, but do not introduce speculative abstraction layers.
6. Complete modules end-to-end: design, implementation, documentation and consolidated acceptance before moving to the next capability.
7. Passing CI is not production readiness. Public exposure requires separate deployment, security and operational acceptance.

## Delivery stages

### Stage 0 — Current foundation and repository integrity
- Keep one mainline workflow and finish each change on main.
- Keep CI covering MCP, Runtime, Gateway, Console build and full Compose E2E.
- Maintain architecture/security docs and explicitly record limitations.
- Do not deploy publicly as part of routine development.
Exit criteria: reproducible full CI, clear service boundaries, no false claims about deployment readiness.

### Stage 1 — Daily-use browser reliability
- Validate session create/use/close flows from both MCP and Console.
- Improve navigation, tabs, page loading, action timeout behavior and error reporting.
- Make state transitions and user feedback consistent.
- Exercise long-running sessions, Runtime restart/lost sessions, tab churn and concurrent close/action behavior.
- Add tests at module boundaries rather than repeatedly testing every line-level edit.
Exit criteria: repeated real-world self-use workflows complete without stale UI state, orphaned contexts or ambiguous failures.

Reliability work completed on 2026-12-16 (CI green on the recorded mainline revision):
- Same-session page commands are serialized so navigation, actions, snapshots, screenshots and tab changes cannot interleave.
- A navigation/history timeout quarantines the affected tab until a later explicit navigation succeeds; late page completion does not silently re-enable controls.
- Unexpected BrowserContext closure and Browser process disconnection remove dead sessions from Runtime inventory and trigger best-effort archive finalization.
- Active-session step screenshots are bounded (100 retained by default); pruned files are reflected by `screenshotAvailable: false` in the timeline.
- Playwright tracing is bounded to the first 100 timeline operations by default and a 50 MiB final archive limit; normal browser control and timeline/diagnostic capture continue after tracing stops.

### Stage 2 — Page understanding and interaction quality
- Improve accessibility snapshots and semantic element references.
- Handle stale references and dynamic page changes predictably.
- Add bounded extraction of visible page content and structured page metadata.
- Preserve input secrecy: do not include passwords, OTPs or current form values in snapshots, diagnostics or archives by default.
- Keep arbitrary model-supplied JavaScript disabled.
Exit criteria: an AI client can inspect common pages, identify controls, perform validated actions and explain failures using evidence.

### Stage 3 — Personal profile and session persistence
This is a separately designed security feature, not an automatic cookie dump.
Before implementation, specify explicit user opt-in; encryption at rest and key rotation; strict owner/profile isolation; secrets never returned through ordinary MCP tools or Console APIs; granular profile scopes; expiration, revocation and deletion semantics; backup/restore and crash-recovery behavior; and warnings for sensitive browser state.
Exit criteria: profile lifecycle and threat model are documented and tested before any credential-bearing state is persisted.

### Stage 4 — Trace and operations maturity
- Runtime liveness/readiness endpoints and authenticated runtime resource snapshots.
- Console visibility for Browser engines, sessions/contexts/tabs, active operations, process memory and artifact-volume capacity.
- Improve archive search, filtering, export and retention management.
- Keep operation-to-diagnostic links evidence-based and visibly heuristic.
- Add operational health, resource usage and capacity visibility.
- [x] Verify ordinary DNS forwarding and real Squid DNS rebinding behavior in the isolated Compose CI stack (public CONNECT 200, rebound loopback CONNECT 403); this is not a full DNS implementation or connection-race audit.
- [x] Pin Console CSRF Origin checks to the configured public origin and validate the preserved Host; forwarded host/protocol headers are not trusted.
- [x] Add self-service password change with current-password verification, session/OAuth grant revocation, browser-session closure and forced reauthentication.
- [x] Document PostgreSQL, Gateway–Runtime token, confidential OAuth client and account password rotation procedures.
- [x] Add a non-destructive isolated PostgreSQL + Runtime artifact restore-drill script with checksum verification.
- [x] Execute the restore drill in the isolated Compose CI deployment, including restoration checks and service restart; the latest mainline CI run passed.
- [x] Add a deployment preflight for secret format/length/independence, public URL consistency, environment-file permissions, Compose host-port exposure and network isolation; execute it before Compose startup in CI.
- [x] Add automated negative tests for invalid deployment secrets, duplicate settings, mismatched public origins, incorrect MCP resource paths and permissive environment-file modes.
- [ ] Validate the automated encrypted backup creator (`deploy/backup-create.sh`) in CI and an isolated operator environment; confirm plaintext cleanup, service restart on failure, and optional off-host upload verification.
- [ ] Execute the restore drill against a separately operated test deployment and record the measured recovery result; CI success does not replace a live-environment rehearsal.
Exit criteria: failures can be investigated, resource limits are visible and operational recovery is repeatable.

### Stage 5 — Optional capability modules
Only after the core is dependable, consider separately scoped modules: web page extraction; web search; multi-step task orchestration; and goal-driven Agent execution.
These must consume existing Gateway-authorized browser capabilities. They must not bypass ownership, scopes, egress controls or evidence capture, and they should not be embedded into the Browser Runtime.

## Commercialization boundary

If Lixh is later offered to other users, add commercial controls as a separate product layer: organization/workspace membership and delegated administration; per-user and per-workspace quotas; usage metering and billing; tenant-level retention and data export; operational support and abuse controls; deployment and capacity isolation choices.

Do not implement these now. The existing owner identity and scope model should remain the authorization foundation, with organization membership introduced only when there is a concrete multi-user requirement.

## Current known gaps
- Runtime BrowserContexts are in memory and are lost on Runtime restart.
- Durable browser profiles and session restoration are not implemented.
- There is no general-purpose web search or extraction product.
- There is no autonomous goal-execution agent.
- Runtime routing currently assumes one configured worker endpoint.
- BrowserContext isolation is not an OS-level exploit sandbox.
- Dedicated controlled DNS rebinding verification now passes in CI; broader DNS implementation and connection-race auditing remains outstanding.
- CI validates the isolated test stack, not a deployed production service.