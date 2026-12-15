import test from "node:test";
import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createMcpServer } from "../src/server.mjs";

const accessToken = "C".repeat(43);

test("serves tools over real Streamable HTTP using the official MCP client", async () => {
  const calls = [];
  const gateway = {
    async validateToken(token) {
      assert.equal(token, accessToken);
      return { active: true, scopes: ["browser.sessions.read"] };
    },
    async request(input) {
      calls.push(input);
      return { kind: "json", data: { sessions: [] } };
    }
  };
  const handler = createMcpHandler(({ requestInfo }) => {
    const authorization = requestInfo.headers.get("authorization") ?? "";
    const token = authorization.replace(/^Bearer /i, "");
    return createMcpServer({ gateway, accessToken: token, authChallenge: 'Bearer resource_metadata="https://browser.example/.well-known/oauth-protected-resource/mcp"' });
  }, { responseMode: "auto" });

  const transport = new StreamableHTTPClientTransport(new URL("http://mcp.test/mcp"), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
    fetch: (url, init) => handler.fetch(new Request(url, init))
  });
  const client = new Client(
    { name: "lixh-http-protocol-test", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } }
  );

  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 13);
    const listTool = tools.tools.find(tool => tool.name === "lixh_browser_list_sessions");
    assert.deepEqual(listTool._meta.securitySchemes, [{ type: "oauth2", scopes: ["browser.sessions.read"] }]);
    const result = await client.callTool({ name: "lixh_browser_list_sessions", arguments: {} });
    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(result.content[0].text), { sessions: [] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].token, accessToken);
    assert.equal(calls[0].path, "/api/lixh-browser/sessions");
  } finally {
    await client.close();
    await handler.close();
  }
});

test("serves anonymous HTTP discovery and returns a tool-level OAuth challenge", async () => {
  let gatewayCalls = 0;
  const gateway = {
    async validateToken() {
      gatewayCalls++;
      const error = new Error("invalid token");
      error.status = 401;
      throw error;
    },
    async request() {
      gatewayCalls++;
      return { kind: "json", data: {} };
    }
  };
  const handler = createMcpHandler(({ requestInfo }) => {
    const authorization = requestInfo.headers.get("authorization") ?? "";
    const match = authorization.match(/^Bearer ([A-Za-z0-9_-]{43})$/i);
    return createMcpServer({
      gateway,
      accessToken: match?.[1] ?? null,
      authChallenge: 'Bearer resource_metadata="https://browser.example/.well-known/oauth-protected-resource/mcp"'
    });
  }, { responseMode: "auto" });
  const transport = new StreamableHTTPClientTransport(new URL("http://mcp.test/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init))
  });
  const client = new Client(
    { name: "lixh-anonymous-http-test", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } }
  );
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 13);
    const result = await client.callTool({ name: "lixh_browser_list_sessions", arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result._meta["mcp/www_authenticate"][0], /resource_metadata=/);
    assert.match(result._meta["mcp/www_authenticate"][0], /scope="browser.sessions.read".*error="invalid_token"/);
    assert.equal(gatewayCalls, 0);
  } finally {
    await client.close();
    await handler.close();
  }
});
