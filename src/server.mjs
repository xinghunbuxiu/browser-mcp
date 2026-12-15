import { McpServer } from "@modelcontextprotocol/server";
import { registerBrowserTools } from "./tools.mjs";

export function createMcpServer({ gateway, accessToken, authChallenge }) {
  const server = new McpServer({
    name: "lixh-browser-mcp-server",
    version: "0.1.0"
  });
  registerBrowserTools(server, gateway, accessToken, authChallenge);
  return server;
}
