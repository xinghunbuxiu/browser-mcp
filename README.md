# Lixh Browser

Lixh Browser is a browser execution service with a GPT-facing MCP adapter.

This repository is being migrated in stages from the original platform repository. It currently contains these components:

- `browser-runtime/` — Playwright service that launches Chromium and WebKit, owns browser contexts, tabs, navigation, actions and screenshots.
- `gateway/` — identity, OAuth, session ownership and the authorized backend entry point.
- `console/` — React + Vite PC console for login, session management, browser navigation, screenshots and validated actions.
- `src/` — MCP Streamable HTTP adapter. It authenticates tool calls through the Gateway and delegates browser operations; it does not launch browsers itself.

## Component ownership

| Component | Location | Status |
| --- | --- | --- |
| Browser Runtime | `browser-runtime/` | Migrated; prototype limitations remain |
| MCP Server | `src/` | Migrated and independently tested |
| Gateway / OAuth / identity | `gateway/` | Migrated; integration CI passed |
| Browser Console | `console/` | Migrated; build/typecheck CI added |
| Deployment stack | Original platform repository, `cloud/deploy/` | Migration pending |

The old platform repository remains the integration/deployment source until deployment configuration is migrated and the complete stack is verified. The old Console and Worker copies must not be deleted before that cutover.

## Browser Runtime

Requirements: Node.js 22+, Chromium and WebKit Playwright browsers.

```sh
cd browser-runtime
npm install
npx playwright install chromium webkit
LIXH_BROWSER_WORKER_TOKEN='replace-with-a-long-random-secret' npm run dev
```

The Worker listens on `127.0.0.1:4318` by default. It must only be reachable by the trusted Gateway on a private network; do not expose the Worker API publicly.

Build the runtime container from the repository root:

```sh
docker build -f browser-runtime/Dockerfile -t lixh-browser-runtime browser-runtime
```

Run its test suite:

```sh
cd browser-runtime
npm install
npm test
```

## Gateway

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

## Browser Console

Requirements: Node.js 22+.

Start Browser Runtime and Gateway first. Configure Gateway secrets as described in [Gateway README](gateway/README.md), then run:

```sh
cd console
npm install
npm run dev
```

Vite listens on `127.0.0.1:4173` and proxies `/api` to Gateway at `127.0.0.1:4319`. The Console uses the Gateway's HttpOnly login cookie; the Browser Runtime bearer token is never sent to the browser UI.

The page preview is authenticated JPEG screenshot polling every 1.5 seconds, not a video stream or WebRTC. Device profiles emulate browser characteristics and are not physical Android/iOS devices.

Build and type-check:

```sh
npm run build --prefix console
```

## MCP Server

Requirements: Node.js 22+.

```sh
npm install
npm test
npm start
```

The MCP endpoint is `/mcp` (default port `4320`). The Gateway remains its only backend dependency.

## Security boundaries

- Browser Runtime launches and controls browser processes; MCP does not.
- MCP never calls the Worker directly. Browser operations go through Gateway authorization.
- The Worker must have no direct Internet route in production; browser egress must use the enforced outbound proxy.
- BrowserContext isolation is not an exploit sandbox. Use container/VM isolation, resource limits and a hardened host.
- Browser sessions are currently in-memory. Worker restart loses active contexts; durable session restoration is not implemented.
- The Browser Runtime is not production-ready. Do not expose it to untrusted traffic.

## Migration policy

Migrate and validate one component at a time. Keep the original component intact until its replacement is integrated, tested and the deployment references have been switched. No deployment or public exposure is implied by a repository migration.
