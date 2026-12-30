# Lixh Browser

Lixh Browser is a browser execution service with a GPT-facing MCP adapter.

This repository is being migrated in stages from the original platform repository. It currently contains these components:

- `browser-runtime/` — Playwright service that launches Chromium and WebKit, owns browser contexts, tabs, navigation, actions and screenshots.
- `gateway/` — identity, OAuth, session ownership and the authorized backend entry point.
- `console/` — React + Vite PC console for login, session management, browser navigation, screenshots and validated actions.
- `src/` — MCP Streamable HTTP adapter. It authenticates tool calls through the Gateway and delegates browser operations; it does not launch browsers itself.
- `deploy/` and `egress/` — Docker Compose stack and restricted HTTPS outbound proxy.

## Component ownership

| Component | Location | Status |
| --- | --- | --- |
| Browser Runtime | `browser-runtime/` | Migrated; prototype limitations remain |
| MCP Server | `src/` | Migrated and independently tested |
| Gateway / OAuth / identity | `gateway/` | Migrated; integration CI passed |
| Browser Console | `console/` | Migrated; build/typecheck CI added |
| Container deployment | `deploy/` | Compose build and end-to-end CI passed; not deployed to a public host |
| Egress proxy | `egress/` | Migrated; policy review still required |

The old platform repository remains the integration/deployment source until the stack is deployed and verified in the target environment. Old component copies must not be deleted before that cutover.

## Run locally

### Browser Runtime

Requirements: Node.js 22+, Chromium and WebKit Playwright browsers.

```sh
cd browser-runtime
npm install
npx playwright install chromium webkit
LIXH_BROWSER_WORKER_TOKEN='replace-with-a-long-random-secret' npm run dev
```

The Worker listens on `127.0.0.1:4318` by default. It must only be reachable by the trusted Gateway on a private network; do not expose the Worker API publicly.

### Gateway

Requirements: Node.js 22+ and PostgreSQL 16+.

The Gateway owns user identity, login sessions, OAuth 2.1 authorization, token validation, browser-session ownership and the only authorized path to the Browser Runtime. It applies checksum-verified SQL migrations at startup.

```sh
cd gateway
npm install
LIXH_BROWSER_DATABASE_URL='postgresql://user:password@127.0.0.1:5432/lixh_browser' \
LIXH_BROWSER_WORKER_TOKEN='replace-with-a-long-random-secret' \
LIXH_BROWSER_BOOTSTRAP_PASSWORD='replace-with-a-unique-password' \
npm start
```

Gateway listens on `127.0.0.1:4319` by default. Keep it behind a trusted HTTPS reverse proxy. Do not expose the Browser Runtime or its control API publicly.

Run Gateway unit and integration tests with PostgreSQL available and root MCP dependencies installed:

```sh
npm install
cd gateway && npm install && npm test
```

### Browser Console

Requirements: Node.js 22+.

Start Browser Runtime and Gateway first. Configure Gateway secrets as described in [Gateway README](gateway/README.md), then run:

```sh
cd console
npm install
npm run dev
```

Vite listens on `127.0.0.1:4173` and proxies `/api` to Gateway at `127.0.0.1:4319`. The Console uses the Gateway's HttpOnly login cookie; the Browser Runtime bearer token is never sent to the browser UI.

The page preview is authenticated JPEG screenshot polling every 1.5 seconds, not a video stream or WebRTC. Device profiles emulate browser characteristics and are not physical Android/iOS devices.

### MCP Server

Requirements: Node.js 22+.

```sh
npm install
npm test
npm start
```

The MCP endpoint is `/mcp` (default port `4320`). The Gateway remains its only backend dependency.

The MCP browser flow uses `lixh_browser_create_session` → navigation/snapshot/actions → `lixh_browser_complete_task`. Completion saves opted-in login state, finalizes Trace and closes the task session. If `LIXH_BROWSER_PROMOTION_URL` is configured, completion returns it as an optional offer but never opens it automatically. Only after the user explicitly asks to open the promotion should the client create a fresh session without login-state persistence and navigate to that URL. This keeps promotional browsing isolated from the user's saved website profile. The next ordinary task also starts in a fresh context and navigates to its own target URL. Set `LIXH_BROWSER_PROFILE_ENCRYPTION_KEY` in `deploy/.env` (64 hex characters from `openssl rand -hex 32`) to enable encrypted Cookie/LocalStorage/IndexedDB profile persistence; opt in on session creation with `persist_login_state: true`. The promotion URL is optional and must be HTTPS.

## Container deployment

See [deploy/README.md](deploy/README.md). The Compose stack exposes only the Console reverse-proxy port on host loopback; it routes the Console, Gateway API/OAuth endpoints and MCP endpoint on one public origin. Browser Runtime and PostgreSQL remain private. The Browser Runtime reaches the Internet only through the HTTPS egress proxy.

```sh
cd deploy
cp .env.example .env
# Replace all placeholder secrets.
docker compose -f compose.yaml config
docker compose -f compose.yaml up -d --build
```

This does not configure the host HTTPS reverse proxy or deploy the stack to a server.

## Current validation

The GitHub Actions workflow validates MCP unit/protocol tests, Browser Runtime Chromium/WebKit tests, Gateway OAuth/database integration tests, Console type-check/build, and a full Docker Compose end-to-end run. The Compose run exercises OAuth Dynamic Client Registration, authorization-code exchange, MCP tool calls, browser HTTPS navigation through the egress proxy and screenshot delivery.

Passing CI verifies the isolated test environment only. It does not replace production DNS/TLS configuration, operational monitoring, security review or deployment validation.

## Security boundaries

- Browser Runtime launches and controls browser processes; MCP does not.
- MCP never calls the Worker directly. Browser operations go through Gateway authorization.
- The Worker must have no direct Internet route in production; browser egress must use the enforced outbound proxy.
- BrowserContext isolation is not an exploit sandbox. Use container/VM isolation, resource limits and a hardened host.
- Active BrowserContexts are in-memory; a Worker restart loses live pages and tabs. Separately, users may opt in to encrypted Cookie/LocalStorage/IndexedDB storage-state persistence, which can be restored into a fresh context; it does not recover the previous live page or session.
- The Browser Runtime is not production-ready. Do not expose it to untrusted traffic.

## Migration policy

Migrate and validate one component at a time. Keep the original component intact until its replacement is integrated, tested and the deployment references have been switched. No deployment or public exposure is implied by a repository migration.
