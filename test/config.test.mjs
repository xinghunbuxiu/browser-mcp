import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.mjs";

const valid = {
  LIXH_BROWSER_MCP_GATEWAY_URL: "http://gateway:4319",
  LIXH_BROWSER_MCP_RESOURCE_URI: "https://browser.example.com/mcp",
  LIXH_BROWSER_MCP_OAUTH_ISSUER: "https://browser.example.com"
};

test("loads a canonical MCP resource and OAuth issuer", () => {
  const config = loadConfig(valid);
  assert.equal(config.endpointPath, "/mcp");
  assert.equal(config.resourceUri, valid.LIXH_BROWSER_MCP_RESOURCE_URI);
  assert.equal(config.metadataUrl, "https://browser.example.com/.well-known/oauth-protected-resource/mcp");
});

test("rejects a resource URI that differs from the registered MCP endpoint shape", () => {
  assert.throws(() => loadConfig({ ...valid, LIXH_BROWSER_MCP_RESOURCE_URI: "https://browser.example.com/other" }), /canonical HTTPS \/mcp/);
  assert.throws(() => loadConfig({ ...valid, LIXH_BROWSER_MCP_RESOURCE_URI: "http://browser.example.com/mcp" }), /canonical HTTPS \/mcp/);
});

test("rejects insecure or non-origin OAuth issuer values", () => {
  assert.throws(() => loadConfig({ ...valid, LIXH_BROWSER_MCP_OAUTH_ISSUER: "http://browser.example.com" }), /canonical HTTPS origin/);
  assert.throws(() => loadConfig({ ...valid, LIXH_BROWSER_MCP_OAUTH_ISSUER: "https://browser.example.com/issuer" }), /canonical HTTPS origin/);
});

test("rejects Gateway URLs with credentials or non-origin paths", () => {
  assert.throws(() => loadConfig({ ...valid, LIXH_BROWSER_MCP_GATEWAY_URL: "http://user:pass@gateway:4319" }), /HTTP\(S\) origin/);
  assert.throws(() => loadConfig({ ...valid, LIXH_BROWSER_MCP_GATEWAY_URL: "http://gateway:4319/internal" }), /HTTP\(S\) origin/);
});

test("requires the MCP resource and OAuth issuer to share the public origin", () => {
  assert.throws(() => loadConfig({
    ...valid,
    LIXH_BROWSER_MCP_OAUTH_ISSUER: "https://identity.example.com"
  }), /must share the public origin/);
});
