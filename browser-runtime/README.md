# Lixh Browser Playwright Worker (prototype)

Phase A/B and an initial guarded-navigation spike.

## Requirements

- Node.js 22+
- Install dependencies: `npm install`
- Install browsers: `npx playwright install chromium webkit`
- Set `LIXH_BROWSER_WORKER_TOKEN` to a long random secret.

## Run

```sh
npm install
npx playwright install chromium webkit
LIXH_BROWSER_WORKER_TOKEN='replace-with-a-long-random-secret' npm run dev
```

The worker binds to loopback by default (`LIXH_BROWSER_WORKER_HOST=127.0.0.1`). The isolated container deployment overrides this to `0.0.0.0` only inside its private Docker network. The worker exposes:

- `GET /health` — process health and Node version.
- `POST /v1/sessions` — create a session with `{"profile":"android"}` or `{"profile":"iphone"}`. Optional trusted-Gateway fields `ownerId` and `persistLoginState:true` restore an owner-scoped encrypted profile; never call this endpoint from a public client.
- `POST /v1/sessions/{uuid}/back` and `/forward` — traverse browser history on the active tab.
- `GET /v1/sessions/{uuid}/tabs` — list tabs with sanitized URL, title and active state.
- `POST /v1/sessions/{uuid}/tabs` — create a blank tab; `POST /v1/sessions/{uuid}/tabs/{tabId}/activate` and `/close` switch or close a tab. A session is limited to five tabs; the last tab cannot be closed.
- Pages opened by website `window.open()` calls are registered as tabs automatically. All pages in one session share its isolated BrowserContext and request guard.
- `POST /v1/sessions/{uuid}` — navigate using `{"url":"https://example.com/"}`.
- `POST /v1/sessions/{uuid}/actions` — run one bounded action: `click`, `fill`, `type`, `scroll`, `wait`, `select`, `press`, `click_at`, `drag` or `wheel`. `wheel` accepts integer `deltaX`/`deltaY` values from -2000 to 2000 (not both zero); positive values scroll right/down and negative values scroll left/up. Example: `{"type":"click","selector":"button#continue"}`. Input actions use a `value` field; optional `timeoutMs` is clamped to 250–10000 ms. Selectors are CSS only, limited to 256 characters; values are limited to 2048 characters.
- `GET /v1/sessions/{uuid}/events` — retrieve the bounded in-memory action timeline.
- `GET /v1/sessions/{uuid}/screenshot` — capture the active page as a JPEG; requires the Worker bearer token and an existing session.
- `POST /v1/sessions/{uuid}/close` — close the session and finalize its Trace.
- `POST /v1/sessions/{uuid}/complete` — save opted-in login state, close the task session and archive its Trace. When configured, return `promotionUrl` as an optional offer; this endpoint never navigates to it.

Login-state persistence is opt-in per session (`persistLoginState:true`). The Worker encrypts Playwright `storageState` (cookies, localStorage and supported IndexedDB state) with AES-256-GCM under `LIXH_BROWSER_PROFILE_ENCRYPTION_KEY` (64 hex characters), scoped by the Gateway-derived owner identity and device profile. The key must remain stable; without it, persistence requests are rejected. State is saved on normal close and when the task is completed. To open an offered promotion, the client must wait for explicit user approval, create a new session without login-state persistence, navigate to the returned HTTPS URL and close that separate session afterward. Promotion state is never saved into the user's login profile.

Android uses Playwright Chromium with the Pixel 7 descriptor. iPhone uses Playwright WebKit with the iPhone 13 descriptor. These are emulated browser contexts, not real devices or a real WeChat runtime.

## Navigation restrictions

- HTTPS only; URL credentials and non-standard ports are rejected.
- Loopback, private, link-local, reserved and local hostnames are rejected.
- Hostname DNS resolution is delegated to the enforced Squid egress proxy; Squid resolves the name and checks destination IP ranges on the outbound connection path. Worker code rejects non-public IP literals and local/reserved hostnames. Every HTTP(S) request, redirect and subresource is screened before it is sent.
- WebSockets are blocked in this prototype to prevent an unfiltered network path.
- Downloads are disabled and service workers are blocked.
- Navigation returns only a sanitized origin/path label; query strings and fragments are not copied into the timeline.
- Each successful navigation stores a screenshot in the private session artifact directory.

**Critical deployment requirement:** production hostname resolution and all browser egress must pass through the enforced proxy. Do not configure a direct DNS resolver or direct Internet route for the Worker. Squid must resolve each requested hostname, apply its destination-IP ACLs and establish the connection to the checked address; redirects and subresources are also sent through that same proxy. Do not expose this prototype directly to the Internet.

## Isolated Docker deployment

A first-pass deployment stack is provided in `cloud/deploy/compose.yaml`:

- The Gateway and Worker share an internal-only Docker network; neither has a direct Internet route.
- The Worker browser processes use `LIXH_BROWSER_EGRESS_PROXY` (required when `NODE_ENV=production`) and send HTTPS CONNECT traffic through the Squid proxy. The Worker does not resolve public hostnames itself; Squid performs DNS resolution and destination-IP filtering.
- Only the proxy is attached to the external Docker bridge. Compose `gw_priority` explicitly selects the `internet` network as its default gateway and leaves `control` at lower priority. Squid denies non-CONNECT traffic, non-443 ports and destination ranges for private, loopback, link-local, metadata, documentation, multicast and other special-use networks.
- The Gateway is published only on host loopback at `127.0.0.1:4319`; terminate HTTPS at a trusted reverse proxy and preserve the original Host/Origin relationship.
- Worker and Gateway run as unprivileged users with read-only root filesystems, dropped Linux capabilities, no-new-privileges, process/memory/CPU limits and temporary writable filesystems. Trace/screenshot artifacts use a private named volume.

Quick start from the repository root:

```sh
cp cloud/deploy/.env.example .env
# Edit .env and replace all three placeholder secrets with independent random values.
docker compose -f cloud/deploy/compose.yaml config
docker compose -f cloud/deploy/compose.yaml up --build -d
```

Do not expose port 4319 directly to the Internet. Put a TLS reverse proxy in front of it. The Compose stack is an initial isolation baseline, not a substitute for host firewall policy, a hardened Docker daemon, kernel isolation or an external security review. Verify that the host cannot route browser workloads around the proxy, and run the deployment smoke tests before accepting untrusted URLs.

## Security and product limitations

- Trace files and screenshots can contain page content or secrets. They remain private local artifacts and are not downloadable through the API.
- There is no public worker listener, WebSocket control channel, WebRTC video stream, persistent database, multi-worker scheduler or notification adapter. The console currently polls authenticated JPEG screenshots at 1.5-second intervals.
- BrowserContext isolation is not a sandbox against browser exploits. Use an unprivileged OS account, container/VM isolation and resource limits.
- The in-memory session registry is prototype-only and does not survive worker restarts.
- Arbitrary client-side JavaScript, shell commands and Playwright source are not accepted. Action events record the action type and outcome only; selectors and input values are not written to the timeline.
- This worker is not production-ready.
