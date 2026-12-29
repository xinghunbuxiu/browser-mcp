# Public HTTPS reverse proxy

The Compose stack intentionally publishes only the Console container on
`127.0.0.1:4173`. Put a host-level reverse proxy in front of that loopback
listener. Do not publish Gateway, MCP Server, Browser Runtime, PostgreSQL or
the Egress Proxy.

Replace `browser.example.com` with the exact hostname used by all three
settings in `.env`:

- `LIXH_BROWSER_CONSOLE_ORIGIN=https://browser.example.com`
- `LIXH_BROWSER_OAUTH_ISSUER=https://browser.example.com`
- `LIXH_BROWSER_RESOURCE_AUDIENCE=https://browser.example.com/mcp`

The first two values are origins (no path); the resource audience includes
`/mcp`. Keep the hostname and scheme consistent.

## Caddy

If Caddy manages certificates and HTTPS termination, the minimal site is:

```caddyfile
browser.example.com {
    reverse_proxy 127.0.0.1:4173
}
```

Caddy obtains and renews certificates automatically when DNS points to this
host and inbound TCP ports 80 and 443 are reachable. Its reverse proxy
preserves the request Host and manages forwarded headers; do not add rules
that trust client-supplied forwarding headers.

## Nginx

Use this as a starting point when TLS certificates are managed separately:

```nginx
server {
    listen 80;
    server_name browser.example.com;
    return 308 https://browser.example.com$request_uri;
}

server {
    listen 443 ssl;
    http2 on;
    server_name browser.example.com;

    ssl_certificate     /etc/letsencrypt/live/browser.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/browser.example.com/privkey.pem;

    # Reject unexpected Host values rather than proxying them to the app.
    if ($host != browser.example.com) {
        return 444;
    }

    location / {
        proxy_pass http://127.0.0.1:4173;
        proxy_http_version 1.1;

        # Preserve the canonical public Host. Overwrite, do not append or
        # trust, the scheme header supplied by an external client.
        # Preserve an explicitly configured external port as well as the hostname.
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;

        # MCP Streamable HTTP and OAuth responses may remain open.
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

Validate the Nginx configuration (`nginx -t`) and reload it only after the
certificate paths and hostname are correct. If Nginx is itself behind another
proxy or CDN, configure the Nginx Real IP module with explicit trusted proxy
CIDRs before using the upstream client address. Do not blindly trust arbitrary
client-provided `X-Forwarded-For`, `X-Forwarded-Host` or
`X-Forwarded-Proto` values.

## Before exposing the hostname

1. Point the DNS A/AAAA records at the intended host and verify that IPv6
   routing/firewall behavior is intentional.
2. Permit inbound TCP 80/443 only as required by the chosen certificate and
   ingress setup. Keep Docker's application port bound to loopback.
3. Confirm `.env` uses the exact HTTPS origin and resource URI above.
4. Generate independent database, Worker and bootstrap secrets; keep the
   production `.env` outside source control and protect it separately from
   database/artifact backups.
5. Run `docker compose -f compose.yaml config`, then start the stack only in
   the intended environment.
6. From an external client, verify the certificate chain, canonical Host,
   HTTPS redirect, Console login, OAuth discovery/consent, MCP initialization
   and a complete browser session lifecycle.
7. Confirm the Gateway and MCP/Runtime/database ports are not reachable from
   the public Internet.

The inner Console Nginx routes `/api/`, `/oauth/`, `/.well-known/` and
`/mcp` to their respective services. Keep the public URL on one origin and
do not add a path prefix. Gateway pins CSRF Origin validation to
`LIXH_BROWSER_CONSOLE_ORIGIN` and checks the request Host; forwarded headers
are not authentication or Origin trust inputs.

This document is a configuration template, not a validated deployment for a
specific host. The repository's Compose stack has not been publicly deployed
or penetration-tested.
