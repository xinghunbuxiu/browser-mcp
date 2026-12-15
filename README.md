# Lixh Browser

Lixh Browser is a browser execution service with a GPT-facing MCP adapter.

This repository is being migrated in stages from the original platform repository. It currently contains two independent runtime components:

- `browser-runtime/` — Playwright service that launches Chromium and WebKit, owns browser contexts, tabs, navigation, actions and screenshots.
- `src/` — MCP Streamable HTTP adapter. It authenticates tool calls through the Gateway and delegates browser operations; it does not launch browsers itself.

## Component ownership

| Component | Location | Status |
| --- | --- | --- |
| Browser Runtime | `browser-runtime/` | Migrated; prototype limitations remain |
| MCP Server | `src/` | Migrated and independently tested |
| Gateway / OAuth / identity | Original platform repository, `cloud/gateway/` | Migration pending |
| Browser Console | Original platform repository, `cloud/console/` | Migration pending |
| Deployment stack | Original platform repository, `cloud/deploy/` | Migration pending |

The old platform repository remains the integration/deployment source until Gateway, Console and deployment configuration are migrated and the complete stack is verified. The old Worker copy must not be deleted before that cutover.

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
