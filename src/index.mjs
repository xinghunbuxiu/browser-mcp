import { createServer } from "node:http";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { loadConfig } from "./config.mjs";
import { createGatewayClient } from "./gateway-client.mjs";
import { createMcpServer } from "./server.mjs";

const config = loadConfig();
const gateway = createGatewayClient({ baseUrl: config.gatewayUrl });

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...headers
  });
  res.end(JSON.stringify(payload));
}

function bearerToken(value) {
  const match = value?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i);
  return match?.[1] ?? null;
}

const mcpHandler = createMcpHandler(({ requestInfo }) => {
  const accessToken = bearerToken(requestInfo.headers.get("authorization"));
  const authChallenge = `Bearer resource_metadata="${config.metadataUrl}"`;
  return createMcpServer({ gateway, accessToken, authChallenge });
}, {
  responseMode: "auto"
});
const nodeHandler = toNodeHandler(mcpHandler);

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { ok: true, service: "lixh-browser-mcp" });
  }
  if (url.pathname !== config.endpointPath) return sendJson(res, 404, { error: "not found" });
  if (!["POST", "GET", "DELETE"].includes(req.method ?? "")) {
    res.writeHead(405, { allow: "POST, GET, DELETE" });
    return res.end();
  }

  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).origin !== config.resourceOrigin) {
        return sendJson(res, 403, { error: "cross-origin MCP request rejected" });
      }
    } catch {
      return sendJson(res, 403, { error: "invalid Origin header" });
    }
  }
  try {
    await nodeHandler(req, res);
  } catch (error) {
    if (!res.headersSent) sendJson(res, 400, { error: error instanceof Error ? error.message : "invalid MCP request" });
    else res.destroy();
  }
});

server.listen(config.port, config.host, () => {
  process.stdout.write(`Lixh Browser MCP Server listening on ${config.host}:${config.port}/mcp\n`);
});

async function shutdown() {
  await mcpHandler.close();
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeIdleConnections();
  });
}
process.once("SIGINT", () => { void shutdown().catch(error => {
  process.stderr.write(`MCP shutdown failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
}); });
process.once("SIGTERM", () => { void shutdown().catch(error => {
  process.stderr.write(`MCP shutdown failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
}); });
