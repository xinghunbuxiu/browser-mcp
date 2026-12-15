import test from "node:test";
import assert from "node:assert/strict";
import { createGatewayClient } from "../src/gateway-client.mjs";

const token = "A".repeat(43);

test("forwards the caller bearer token without substituting a service credential", async () => {
  let captured;
  const gateway = createGatewayClient({
    baseUrl: "http://gateway:4319",
    fetchImpl: async (url, options) => {
      captured = { url: String(url), options };
      return new Response(JSON.stringify({ sessions: [] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
  });
  const result = await gateway.request({ token, path: "/api/lixh-browser/sessions" });
  assert.deepEqual(result.data, { sessions: [] });
  assert.equal(captured.options.headers.authorization, `Bearer ${token}`);
  assert.equal(captured.options.redirect, "manual");
  assert.equal(Object.keys(captured.options.headers).some(key => key.toLowerCase().includes("worker")), false);
});

test("does not allow caller-selected paths outside the browser Gateway API", async () => {
  const gateway = createGatewayClient({ baseUrl: "http://gateway:4319", fetchImpl: async () => { throw new Error("must not fetch"); } });
  await assert.rejects(gateway.request({ token, path: "/api/admin/users" }), /outside the browser API/);
  await assert.rejects(gateway.request({ token, path: "/oauth/token" }), /outside the browser API/);
  await assert.rejects(gateway.request({ token, path: "/api/lixh-browser/../admin/users" }), /outside the browser API/);
});

test("requires an opaque token in the expected format", async () => {
  const gateway = createGatewayClient({ baseUrl: "http://gateway:4319", fetchImpl: async () => { throw new Error("must not fetch"); } });
  await assert.rejects(gateway.request({ token: "static-worker-secret", path: "/api/lixh-browser/sessions" }), /Bearer Token is required/);
});

test("returns screenshots as MCP image payloads without JSON coercion", async () => {
  const gateway = createGatewayClient({
    baseUrl: "http://gateway:4319",
    fetchImpl: async () => new Response(Buffer.from([0xff, 0xd8, 0xff]), {
      status: 200, headers: { "content-type": "image/jpeg" }
    })
  });
  const result = await gateway.request({ token, path: "/api/lixh-browser/sessions/123e4567-e89b-42d3-a456-426614174000/screenshot" });
  assert.equal(result.kind, "image");
  assert.equal(result.mimeType, "image/jpeg");
  assert.equal(result.data.toString("base64"), "/9j/");
});

test("maps Gateway authorization failures to safe client-facing errors", async () => {
  const gateway = createGatewayClient({
    baseUrl: "http://gateway:4319",
    fetchImpl: async () => new Response(JSON.stringify({ error: "insufficient_scope" }), {
      status: 403, headers: { "content-type": "application/json" }
    })
  });
  await assert.rejects(
    gateway.request({ token, path: "/api/lixh-browser/sessions" }),
    error => error.status === 403 && /missing the required permission/.test(error.message)
  );
});

test("validates the token against the Gateway before MCP protocol handling", async () => {
  let request;
  const gateway = createGatewayClient({
    baseUrl: "http://gateway:4319",
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return new Response(JSON.stringify({ active: true, resource: "https://browser.example.com/mcp" }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
  });
  const result = await gateway.validateToken(token);
  assert.equal(result.active, true);
  assert.equal(request.url, "http://gateway:4319/api/oauth/validate");
  assert.equal(request.options.headers.authorization, `Bearer ${token}`);
});

test("does not allow invalid or revoked tokens through preflight validation", async () => {
  const gateway = createGatewayClient({
    baseUrl: "http://gateway:4319",
    fetchImpl: async () => new Response(JSON.stringify({ active: false }), { status: 401 })
  });
  await assert.rejects(gateway.validateToken(token), error => error.status === 401);
});
