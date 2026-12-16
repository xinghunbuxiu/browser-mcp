# TinyFish comparison and Lixh product boundary

Research date: 2026-12-16

This note compares the public TinyFish product surface with the current implementation in this repository. Vendor performance, reliability and anti-bot figures below are vendor-published claims, not independent test results.

## Executive summary

TinyFish is a broader web-agent platform. Its current public product surface spans web search, page extraction, research, datasets, goal-driven browser automation, managed cloud browsers and monitoring. It also presents identity/profile features for authenticated browser workflows.

Lixh Browser is currently a self-operated browser execution and governance stack exposed through MCP. It owns the Gateway, browser Runtime, session lifecycle, constrained network egress, trace archive and operator Console. It is not yet a full TinyFish-equivalent platform and does not currently include a general-purpose autonomous web-agent engine, web search product, or general-purpose fetch product.

The closest TinyFish counterpart to Lixh's current core is TinyBrowser, not the whole TinyFish platform.

## Product comparison

| Area | TinyFish public offering | Lixh current repository |
| --- | --- | --- |
| Web search | TinySearch, structured live search | Not implemented |
| Page extraction | TinyFetch, rendered page extraction to Markdown/JSON/HTML | Accessibility snapshot and browser observations; not a general fetch/extraction API |
| Goal-driven automation | TinyAgent, natural-language goal execution with adaptive multi-step navigation | MCP exposes explicit browser operations; the connected model/client supplies the reasoning loop |
| Browser runtime | Managed cloud Chromium, Playwright/Puppeteer/CDP access | Self-operated Playwright Chromium and WebKit Runtime |
| MCP | Official MCP server exposes search, fetch, automation, browser sessions, profiles and monitors | Lixh Browser MCP Server exposes owned-session browser tools through Gateway |
| Identity and profiles | TinyProfiles and TinyVault are advertised for persistent signed-in sessions and credential handling | OAuth user identity, scopes and session ownership; durable browser profile restoration is not implemented |
| Network access | Proxy routing and infrastructure-level anti-bot handling are advertised | Controlled HTTPS egress proxy, restrictive destination policy; no equivalent anti-bot or residential proxy product |
| Traceability | Run results, logs, screenshots and source URLs | Timeline, screenshots, diagnostics, network waterfall, trace ZIP and evidence-linked heuristic summaries |
| Operations | Hosted service, shared API key and wallet billing | Self-operated deployment and infrastructure ownership |
| Browser interface | CDP endpoint plus familiar automation frameworks | Validated MCP/Gateway operations; no public raw CDP endpoint |

## Important architectural distinction

TinyFish's TinyBrowser is a managed browser service: the customer creates a remote Chromium session and connects over CDP/Playwright/Puppeteer. TinyAgent is a separate higher-level product that accepts a goal and performs the browser workflow. TinySearch and TinyFetch are separate access primitives.

Lixh deliberately separates:
- MCP Server: protocol adapter and tool surface.
- Gateway: OAuth identity, user/session ownership, scopes, lifecycle policy and the only authorized Runtime entry point.
- Browser Runtime: actual Playwright browser processes, contexts, tabs, snapshots, actions, screenshots and trace capture.
- Egress Proxy: controlled outbound HTTPS path.
- Console: operator view for live sessions, diagnostics and archived evidence.

This is not merely a naming difference. Lixh's explicit Gateway and validated tool calls prioritize controlled authority boundaries and inspectable operations. TinyFish's public positioning prioritizes managed convenience, access reliability and higher-level goal completion.

## What Lixh should learn

1. **Keep the browser runtime independent from the MCP protocol.** This separation already exists and should remain stable.
2. **Keep a useful explicit-control surface.** Snapshot IDs, element references, validated actions, tab controls and diagnostics make browser operations inspectable and reproducible.
3. **Treat run history as a first-class product capability.** Lixh already has a strong foundation in correlated diagnostics, screenshots, trace archives and evidence references. Continue improving searchability, retention, export and operator usability.
4. **Design persistent profiles as a separate security feature.** Do not silently persist cookies or LocalStorage. Before implementation, define explicit user consent, encryption at rest, per-user isolation, access scopes, revocation, retention, export/import and recovery semantics.
5. **Keep goal planning outside the Runtime.** A higher-level agent may orchestrate the existing MCP tools later, but it must not turn the Runtime into an uncontrolled LLM executor or bypass Gateway policy.
6. **Do not copy anti-bot claims as a feature shortcut.** Lixh's current egress boundary is designed around controlled outbound access. Any future access-compatibility work needs a clear legal/policy scope and must not weaken SSRF, DNS, private-network or tenant-isolation controls.
7. **Do not expose raw CDP by default.** CDP is powerful and can bypass the narrow semantics of validated MCP operations. If ever required, it needs a separately scoped capability, short-lived credentials, strict session ownership and explicit audit coverage.

## Current gaps and limits

- Browser execution state is in memory. Runtime restart loses active BrowserContexts.
- Durable browser profile/session restoration is not implemented.
- Lixh does not provide TinySearch or TinyFetch equivalents.
- Lixh does not implement TinyAgent-style autonomous goal execution.
- The current deployment assumes one configured Runtime endpoint; multi-worker routing is not implemented.
- BrowserContext isolation is not an OS/container/VM exploit sandbox.
- The DNS rebinding path still requires a dedicated controlled resolver/domain test.
- Passing CI validates the isolated Compose environment, not production readiness.

## Recommended positioning

Position Lixh as a **self-operated, auditable browser execution platform with an MCP interface**, not as a clone of TinyFish.

The near-term priority should be operational correctness and secure browser capabilities: session ownership/lifecycle, page understanding, reliable actions, diagnostics, trace evidence, controlled egress and Console usability. Search, extraction pipelines, durable profiles and autonomous goal execution should be separately scoped product modules rather than rushed into the Runtime.

## Public sources

- TinyFish product overview: https://www.tinyfish.ai/
- TinyBrowser: https://www.tinyfish.ai/browser
- TinyAgent: https://www.tinyfish.ai/agent
- TinyFish MCP tool catalogue: https://github.com/tinyfish-io/tinyfish-mcp-server/blob/main/docs/tools.md
- TinyFish product naming and expansion: https://www.tinyfish.ai/blog/reintroducing-tinyfish-products
- TinyBrowser architecture overview: https://www.tinyfish.ai/blog/what-is-tinybrowser
