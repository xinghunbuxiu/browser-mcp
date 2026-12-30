# Lixh Browser deployment

This Compose stack is aligned with the repository layout. It runs PostgreSQL, the Browser Runtime, Gateway, MCP Server, an HTTPS-only browser egress proxy, and the Console reverse-proxy/static frontend.

## Requirements

- Docker Engine with Docker Compose v2.
- A host reverse proxy or edge proxy that terminates HTTPS and forwards the public hostname to `127.0.0.1:4173`.
- A DNS name whose public origin matches `LIXH_BROWSER_OAUTH_ISSUER` and `LIXH_BROWSER_CONSOLE_ORIGIN`.

## Configure and start

```sh
cp .env.example .env
# Replace every placeholder with independently generated secrets.
# Keep this file private: chmod 600 .env
chmod 600 .env
node preflight.mjs --env-file .env --compose
docker compose --env-file .env -f compose.yaml up -d --build
```

The preflight rejects placeholder/reused/weak secrets, duplicate keys, inconsistent public URLs, permissive `.env` file modes and unexpected published Compose ports. Run it before every deployment; `--compose` additionally requires Docker Compose and verifies that only the Console loopback port is published. It does not prove that DNS, TLS, firewall rules or upstream proxy behavior are correct.

Set `LIXH_BROWSER_CONSOLE_ORIGIN` to the exact public HTTPS origin (scheme, hostname and optional port; no path). Gateway compares browser mutation Origin headers against this fixed value and also requires the request Host to match it. The outer reverse proxy must preserve the public Host; `X-Forwarded-Host` and `X-Forwarded-Proto` are not trusted as identity or Origin inputs. The Console container is the only published application port and binds to host loopback at `127.0.0.1:4173`. Put the public HTTPS reverse proxy in front of it; see [reverse-proxy.md](reverse-proxy.md) for Caddy and Nginx starting configurations and the pre-exposure checklist. The Console Nginx routes:

- `/` to the static React application.
- `/api/*`, `/oauth/*`, and `/.well-known/*` to Gateway.
- `/mcp` to MCP Server.

This keeps browser login cookies, OAuth endpoints and MCP on one public origin. Configure the outer HTTPS proxy to preserve the original `Host` and set `X-Forwarded-Proto: https`. Do not publish Gateway, MCP, Browser Runtime, PostgreSQL, or the egress proxy directly.

## Backup and restore

Before relying on a single-host deployment, configure encrypted off-host backups for PostgreSQL and the Runtime artifact volume. Follow [backup-restore.md](backup-restore.md) for the maintenance-window procedure and restore drill, plus [backup-encryption.md](backup-encryption.md) for client-side encryption, off-host storage, recovery-key escrow and verification. Keep deployment secrets separately in a secret manager; do not store the production `.env` beside unencrypted database dumps.

Follow [secret-rotation.md](secret-rotation.md) for PostgreSQL, Gateway–Runtime token, confidential OAuth client and account password rotation procedures.

## Browser extension rollout

For the first Chrome/Edge device pairing, WebSocket connectivity, revocation and optional promotion test, follow [extension-deployment-and-test.md](../docs/extension-deployment-and-test.md). The extension is currently installed as an unpacked developer extension; it is not published to either browser store.

## End-to-end validation

The GitHub Actions `deployment-e2e` job builds and starts this Compose stack with isolated CI secrets, then verifies:

1. Console ingress and administrator login through the published host port.
2. ChatGPT Client ID Metadata Document retrieval through the Gateway egress proxy.
3. OAuth consent, authorization-code exchange and access/refresh token issuance.
4. MCP Streamable HTTP initialization and browser-tool discovery.
5. Authenticated MCP calls to create a browser session, navigate to an HTTPS page through the egress proxy, capture a JPEG screenshot and close the session.
6. Direct Console-to-Gateway browser session operations.
7. Self-service password change, revocation of the old Console session and OAuth access token, rejection of the old password, and successful reauthentication with the new password.

The test removes all containers, networks and volumes after completion. It does not deploy to a public domain or preserve CI data. The [backup-restore-smoke.sh](backup-restore-smoke.sh) drill runs after the Console/MCP E2E flow and restores PostgreSQL and Runtime artifacts into isolated temporary resources. It also remains available for an operator-run drill on an isolated test deployment.

## Network boundaries

- The `control` network is internal. Browser Runtime and Gateway have no direct Internet route.
- Console joins a separate host-ingress `edge` network so the loopback-published port can be reached by the host HTTPS reverse proxy; its other service traffic remains on `control`.
- Only the egress proxy joins both `control` and `internet`; Browser Runtime and Gateway can reach external HTTPS only through this proxy.
- Gateway uses the proxy only for allowlisted OAuth Client ID Metadata Document retrieval; its other application requests remain on the private control network.
- Squid permits CONNECT to TCP/443 and denies special-use/private destination ranges.
- Gateway is the only service allowed to call Browser Runtime.
- PostgreSQL data and browser artifacts use named volumes.

## Important limitations

- Browser Runtime sessions are in-memory. Restarting that container invalidates active browser contexts; the database stores ownership metadata, not a restorable browser process.
- Screenshot preview is periodic JPEG polling, not WebRTC/video streaming.
- BrowserContext isolation is not a host-level security boundary. Use hardened container hosts, resource limits and operational monitoring.
- This stack has not been deployed or penetration-tested. Review proxy headers, TLS, DNS rebinding behavior, outbound policy, backup/restore and resource sizing before production exposure.
