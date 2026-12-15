# Lixh Browser MCP Server

Standalone MCP Streamable HTTP adapter for Lixh Browser.

This repository owns the MCP server only. Browser execution, user identity, OAuth grants, authorization decisions, and session ownership remain in the Lixh Browser Gateway. The MCP server validates each caller token through the Gateway and forwards that same caller token; it does not hold a privileged Worker credential.

## Runtime

- Node.js 22+
- MCP endpoint: `/mcp`
- Default listen port: `4320`
- Gateway is the only backend dependency.

## Configuration

| Variable | Purpose |
| --- | --- |
| `LIXH_BROWSER_MCP_GATEWAY_URL` | Private Gateway origin |
| `LIXH_BROWSER_MCP_RESOURCE_URI` | Canonical public HTTPS MCP resource URI, ending in `/mcp` |
| `LIXH_BROWSER_MCP_OAUTH_ISSUER` | Canonical public OAuth issuer |
| `LIXH_BROWSER_MCP_HOST` | Bind host |
| `LIXH_BROWSER_MCP_PORT` | Bind port |

The resource URI and OAuth issuer must exactly match the Gateway configuration and public reverse-proxy origin. Do not expose the service directly without TLS and a trusted reverse proxy.

## Development

```sh
npm install
npm test
npm start
```

## Container

```sh
docker build -t lixh-browser-mcp-server .
```

The container expects a reachable Gateway and the required environment variables. See deployment guidance in the Lixh Browser platform repository.

## Security boundary

- No direct Worker access.
- No static Worker token or service credential.
- No client-supplied user ID.
- Every tool call is authenticated and authorized by the Gateway.
- OAuth access tokens remain caller-bound and are forwarded to the Gateway.
