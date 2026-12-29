import test from "node:test";
import assert from "node:assert/strict";
import { createCimdClientResolver } from "./oauth-client-metadata.mjs";

const clientId = "https://chatgpt.com/oauth/client.json";
const metadata = {
  client_id: clientId,
  client_name: "ChatGPT",
  redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
  response_types: ["code"],
  token_endpoint_auth_method: "private_key_jwt",
  token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
  jwks_uri: "https://chatgpt.com/oauth/jwks.json"
};

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

test("accepts an allowlisted ChatGPT Client ID Metadata Document and public-client auth method", async () => {
  let requestedUrl;
  const resolver = createCimdClientResolver({
    allowedHosts: ["chatgpt.com"],
    fetchImpl: async (url, init) => {
      requestedUrl = url.href;
      assert.equal(init.redirect, "error");
      assert.equal(init.method, "GET");
      return jsonResponse(metadata);
    }
  });
  assert.equal(resolver.enabled, true);
  assert.equal(resolver.isSupportedClientId(clientId), true);
  assert.deepEqual(await resolver.resolve(clientId), {
    clientId,
    clientName: "ChatGPT",
    redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"]
  });
  assert.equal(requestedUrl, clientId);
});

test("accepts ChatGPT's explicit public-client authentication-method override", async () => {
  const overrideClientId = clientId + "?token_endpoint_auth_method=none";
  const overrideMetadata = { ...metadata, client_id: overrideClientId, token_endpoint_auth_method: "none" };
  let requestedUrl;
  const resolver = createCimdClientResolver({
    allowedHosts: ["chatgpt.com"],
    fetchImpl: async url => {
      requestedUrl = url.href;
      return jsonResponse(overrideMetadata);
    }
  });
  assert.equal(resolver.isSupportedClientId(overrideClientId), true);
  assert.deepEqual(await resolver.resolve(overrideClientId), {
    clientId: overrideClientId,
    clientName: "ChatGPT",
    redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"]
  });
  assert.equal(requestedUrl, overrideClientId);
});

test("rejects untrusted hosts and unsupported client metadata URL paths without fetching", async () => {
  let called = false;
  const resolver = createCimdClientResolver({
    allowedHosts: ["chatgpt.com"],
    fetchImpl: async () => { called = true; return jsonResponse(metadata); }
  });
  assert.equal(resolver.isSupportedClientId("https://evil.example/oauth/client.json"), false);
  assert.equal(resolver.isSupportedClientId("https://chatgpt.com/oauth/client.json?x=1"), false);
  assert.equal(resolver.isSupportedClientId("https://chatgpt.com/other/client.json"), false);
  assert.equal(resolver.isSupportedClientId("http://chatgpt.com/oauth/client.json"), false);
  assert.equal(called, false);
});

test("rejects a metadata document whose client identity or auth capabilities do not match", async () => {
  const resolver = createCimdClientResolver({
    allowedHosts: ["chatgpt.com"],
    fetchImpl: async () => jsonResponse({ ...metadata, client_id: "https://other.example/client.json" })
  });
  await assert.rejects(resolver.resolve(clientId), /invalid_client/);
  const noPublicAuth = createCimdClientResolver({
    allowedHosts: ["chatgpt.com"],
    fetchImpl: async () => jsonResponse({
      ...metadata,
      token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_methods_supported: ["private_key_jwt"]
    })
  });
  await assert.rejects(noPublicAuth.resolve(clientId), /invalid_client/);
  const missingAuthCapabilities = createCimdClientResolver({
    allowedHosts: ["chatgpt.com"],
    fetchImpl: async () => {
      const { token_endpoint_auth_method, token_endpoint_auth_methods_supported, ...withoutAuth } = metadata;
      return jsonResponse(withoutAuth);
    }
  });
  await assert.rejects(missingAuthCapabilities.resolve(clientId), /invalid_client/);
});

test("rejects redirects, non-JSON and oversized metadata documents", async () => {
  const redirect = createCimdClientResolver({
    allowedHosts: ["chatgpt.com"],
    fetchImpl: async () => { throw new TypeError("redirect rejected"); }
  });
  await assert.rejects(redirect.resolve(clientId), /invalid_client/);
  const nonJson = createCimdClientResolver({
    allowedHosts: ["chatgpt.com"],
    fetchImpl: async () => new Response("{}", { status: 200, headers: { "content-type": "text/plain" } })
  });
  await assert.rejects(nonJson.resolve(clientId), /invalid_client/);
  const oversized = createCimdClientResolver({
    allowedHosts: ["chatgpt.com"],
    fetchImpl: async () => new Response(" ".repeat(17 * 1024), { status: 200, headers: { "content-type": "application/json" } })
  });
  await assert.rejects(oversized.resolve(clientId), /invalid_client/);
});
