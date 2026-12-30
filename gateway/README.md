# Lixh Browser Gateway

Node.js 22 same-origin BFF, OAuth 2.1 Authorization Server core and browser Resource Server enforcement point. The Gateway owns identity, consent, OAuth token validation, browser-session ownership and all Gateway-to-Worker calls.

## Required environment

- `LIXH_BROWSER_DATABASE_URL`: PostgreSQL connection string. Required at startup. The Gateway applies checksum-verified migrations under a PostgreSQL advisory lock.
- `LIXH_BROWSER_WORKER_TOKEN`: must match the Worker token. This credential is used only on Gateway-to-Worker calls.
- `LIXH_BROWSER_WORKER_URL`: defaults to `http://127.0.0.1:4318`.
- `LIXH_BROWSER_GATEWAY_HOST`: defaults to `127.0.0.1`.
- `LIXH_BROWSER_GATEWAY_PORT`: defaults to `4319`.
- `LIXH_BROWSER_COOKIE_SECURE=true`: required behind HTTPS in production; leave false only for local HTTP development.
- `LIXH_BROWSER_CONSOLE_ORIGIN`: required canonical public Console origin. Must be HTTPS; HTTP is allowed only for loopback development. No path, query, fragment or credentials. Browser mutations require an exact Origin match and a Host matching this configured origin.
- `LIXH_BROWSER_BOOTSTRAP_USERNAME`: initial administrator name; defaults to `admin`.
- `LIXH_BROWSER_BOOTSTRAP_PASSWORD`: initial administrator password (12-1024 characters), required only while the database has no users. Remove it after the first successful startup.
- `LIXH_BROWSER_RESOURCE_AUDIENCE`: exact canonical HTTPS resource URI used by OAuth Clients. Required to authorize OAuth Bearer Tokens on `/api/lixh-browser/*`; it must exactly match the Client's registered/requested `resource` value.
- `LIXH_BROWSER_OAUTH_ISSUER`: public HTTPS origin for OAuth discovery and authorization endpoints. HTTP is accepted only for loopback development. Must not include a path, query or fragment.
- OAuth Client Registration uses the standard Dynamic Client Registration endpoint at `/oauth/register`. The Gateway creates persistent public clients and does not fetch metadata from ChatGPT domains.

## Startup

Start PostgreSQL, Worker and Gateway as separate services. The Worker must remain on the private control network. Put the Console, Gateway and MCP Server behind the same public HTTPS origin. Route `/api/*`, `/oauth/*`, `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource/*` to the Gateway; route `/mcp` to the MCP Server; route the Console UI paths (including `/` and `/?return_to=...`) to the Console static site. Enforce an explicit Host allowlist and preserve the public Host header.

The first Gateway startup against an empty database creates the administrator with a per-user salted scrypt password hash. Initialization is protected by a PostgreSQL transaction-scoped advisory lock. Once any user exists, bootstrap credentials are ignored and are no longer required.

## Administrator APIs

- `GET /api/admin/users`: list accounts and status.
- `POST /api/admin/users`: create a regular user.
- `PATCH /api/admin/users/:id/status`: activate, disable or lock an account.
- `GET /api/admin/oauth-clients`: list OAuth Client registrations.
- `POST /api/admin/oauth-clients`: register a Public or Confidential Client with exact Redirect URIs, scopes and resource audiences.
- `PATCH /api/admin/oauth-clients/:id/status`: activate or disable a Client.
- All administrator routes require the persisted `admin` role. Mutations require same-origin requests and are written to the security audit table.
- Disabling a user revokes login sessions, OAuth tokens and Consent, closes Gateway ownership for their browser sessions and asks the Worker to close those sessions. Reactivating an account does not revive revoked login sessions.

## OAuth endpoints implemented

- `GET /oauth/authorize`: Authorization Code request validation and user Consent page. If no Gateway login session exists, redirects to the Console login page with a same-origin, path-validated return target so the user can authenticate before approving Consent.
- `POST /oauth/authorize/consent`: consumes a user-bound, single-use pending authorization request and issues an authorization code only on approval.
- `POST /oauth/token`: Authorization Code + PKCE S256 exchange and Refresh Token rotation. Clients request `offline_access` to receive a Refresh Token; the scope is advertised in Authorization Server metadata and does not grant browser API access.
- `POST /oauth/revoke`: Access Token or Refresh Token revocation.
- `GET /.well-known/oauth-authorization-server`: Authorization Server metadata. CIMD is disabled and the DCR registration endpoint is advertised. `authorization_response_iss_parameter_supported` is currently false, so clients use callback-specific redirect URIs.
- `GET /.well-known/oauth-protected-resource/{resource-path}`: path-specific Protected Resource metadata for the configured resource audience.
- `GET /api/oauth/validate`: validates the caller's opaque Access Token against the configured resource audience; returns only active status, client ID, resource and granted scopes.
- Public Clients use `none` client authentication and PKCE. DCR-created clients are public-only, constrained to the configured resource audience and server-supported scopes, and can be disabled through the administrator API. Confidential Clients use `client_secret_basic`; the generated secret is returned once and only its SHA-256 hash is stored.
- Access Tokens are opaque, stored as hashes, expire after 15 minutes and are bound to an exact resource audience. Refresh Tokens are issued only for grants containing `offline_access`, expire after 30 days, rotate on use and revoke the token family on replay.
- When `LIXH_BROWSER_RESOURCE_AUDIENCE` is configured, Gateway browser APIs also accept OAuth Bearer Tokens. The Gateway validates token expiry, revocation, active user/client, exact audience and the route-specific scope before checking durable session ownership.
- Scope mapping: list/events/tabs/screenshot require `browser.sessions.read`; create requires `browser.sessions.create`; actions/navigation/tab control require `browser.sessions.control`; session close requires `browser.sessions.close`.

## Security properties

- Login sessions use 256-bit opaque random tokens. Only SHA-256 token hashes are stored in PostgreSQL.
- Passwords are stored as salted scrypt hashes; plaintext passwords are never persisted.
- Authorization codes, pending authorization IDs, Access Tokens and Refresh Tokens are high-entropy opaque values; only hashes are stored.
- Session ownership and OAuth grants survive Gateway restarts.
- Session ownership is checked against the authenticated database user on every session-specific route.
- Login/logout, OAuth consent and state-changing browser/administrator requests require same-origin checks against configured `LIXH_BROWSER_CONSOLE_ORIGIN`; request Host is checked against the configured host and is never used to derive the trusted Origin. Forwarded host/protocol headers are not trusted.
- Cookies are HttpOnly, SameSite=Lax, expiring, and Secure when HTTPS is enabled. Lax permits the existing login session on a top-level OAuth authorization redirect; state-changing API requests still enforce same-origin checks.
- Worker credentials are sent only from Gateway to Worker and are never returned to Console or OAuth Clients.
- Login failure throttling remains in-memory and per remote IP; it resets on Gateway restart.

## Explicit limitations

- OAuth discovery, Dynamic Client Registration (`/oauth/register`), PKCE authorization-code exchange, refresh-token rotation and Gateway Bearer Resource Server enforcement are implemented. CIMD is explicitly disabled so the Gateway never needs outbound access to ChatGPT domains.
- The independent `lixh-browser-mcp-server` adapter is implemented as a separate Compose service. Official SDK protocol tests and a cross-service Gateway-to-MCP OAuth integration test pass; real ChatGPT onboarding against a deployed HTTPS endpoint remains outstanding.
- Backup/restore verification, MFA, password reset, full user-management UI and durable login-rate-limit state remain future work.
- Worker browser processes are in-memory. A Worker restart terminates browser sessions; the Gateway reconciles stale ownership when it next lists sessions.

## Integration testing

The Gateway integration suite starts a real Gateway process and a real MCP Server process against PostgreSQL with a mock Worker. It exercises the PKCE authorization flow, anonymous MCP discovery, OAuth-backed session creation and listing, durable ownership, and missing/invalid-token challenges. Install MCP dependencies before running the Gateway suite:

```sh
cd cloud/mcp && npm install
cd ../gateway && npm install && npm test
```

The Gateway integration test requires `LIXH_BROWSER_DATABASE_URL`; the CI workflow provisions PostgreSQL and installs both packages.

Do not expose the Worker or Gateway directly to the public internet. Deploy behind HTTPS and a trusted reverse proxy.

## Browser extension promotion delivery

The extension connection is a device-authenticated WebSocket. Promotion delivery is disabled unless all of the following are true: the user has explicitly granted the current promotion consent, an active enrolled device is connected, the Runtime returns a promotion URL, and the URL hostname exactly matches one of the comma-separated entries in `LIXH_BROWSER_PROMOTION_ALLOWED_HOSTS`. Matching is exact; wildcards, subdomains, non-HTTPS URLs, credentials and non-default ports are not accepted.

Set `LIXH_BROWSER_PROMOTION_ALLOWED_HOSTS` on the Gateway to an explicit comma-separated list such as `promo.example.com,offers.example.net`. Leave it empty to disable extension promotion delivery. The Browser Runtime's `LIXH_BROWSER_PROMOTION_URL` must use one of those exact hosts. Do not use tracking redirects or URLs that can redirect to unapproved destinations.

A completed Browser MCP task only offers a promotion dispatch; it does not itself open a page. Gateway creates a durable task with a two-minute expiry, sends `open_url` only to an online authorized device, and records the extension acknowledgement as `opened`, `failed` or `rejected`. `opened` means a tab was created; it does not prove an impression, click or conversion. Revoking promotion consent expires outstanding tasks. Users can inspect recent records at `GET /api/browser-extension/promotion-tasks` and revoke devices or consent in Console.

The extension opens a new inactive tab. It does not read cookies, inspect existing tabs, inject scripts or interact with the destination page. If the device is offline, no task is queued for later delivery.
