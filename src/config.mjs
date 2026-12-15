export function loadConfig(env = process.env) {
  const gatewayUrl = new URL(env.LIXH_BROWSER_MCP_GATEWAY_URL ?? "http://gateway:4319");
  if (!["http:", "https:"].includes(gatewayUrl.protocol) || gatewayUrl.username || gatewayUrl.password
      || gatewayUrl.search || gatewayUrl.hash || gatewayUrl.pathname !== "/") {
    throw new Error("LIXH_BROWSER_MCP_GATEWAY_URL must be an HTTP(S) origin");
  }
  const resourceUri = new URL(env.LIXH_BROWSER_MCP_RESOURCE_URI ?? "");
  if (resourceUri.protocol !== "https:" || resourceUri.username || resourceUri.password
      || resourceUri.search || resourceUri.hash || resourceUri.pathname !== "/mcp") {
    throw new Error("LIXH_BROWSER_MCP_RESOURCE_URI must be the canonical HTTPS /mcp resource URI");
  }
  const issuer = new URL(env.LIXH_BROWSER_MCP_OAUTH_ISSUER ?? "");
  if (issuer.protocol !== "https:" || issuer.username || issuer.password
      || issuer.pathname !== "/" || issuer.search || issuer.hash) {
    throw new Error("LIXH_BROWSER_MCP_OAUTH_ISSUER must be a canonical HTTPS origin");
  }
  if (resourceUri.origin !== issuer.origin) {
    throw new Error("MCP resource URI and OAuth issuer must share the public origin");
  }
  const port = Number(env.LIXH_BROWSER_MCP_PORT ?? 4320);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("LIXH_BROWSER_MCP_PORT must be a valid TCP port");
  return Object.freeze({
    host: env.LIXH_BROWSER_MCP_HOST ?? "0.0.0.0",
    port,
    gatewayUrl: gatewayUrl.origin,
    resourceUri: resourceUri.href,
    resourceOrigin: resourceUri.origin,
    oauthIssuer: issuer.origin,
    endpointPath: "/mcp",
    metadataUrl: new URL("/.well-known/oauth-protected-resource/mcp", issuer).href
  });
}
