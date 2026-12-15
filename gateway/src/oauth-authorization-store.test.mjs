import test from "node:test";
import assert from "node:assert/strict";
import { createOAuthAuthorizationStore } from "./oauth-authorization-store.mjs";

const client = {
  id: "lixh_client",
  client_name: "Lixh MCP",
  status: "active",
  redirect_uris: ["https://client.example/callback"],
  allowed_scopes: ["offline_access", "browser.sessions.read", "browser.sessions.create"],
  allowed_resources: ["https://browser.example/mcp"]
};
const request = {
  responseType: "code",
  redirectUri: "https://client.example/callback",
  state: "state-value-that-is-long-enough",
  scope: "offline_access browser.sessions.read browser.sessions.create",
  codeChallenge: "A".repeat(43),
  codeChallengeMethod: "S256",
  resource: "https://browser.example/mcp"
};

test("validates exact redirect, state, S256 PKCE, scopes and resource audience", () => {
  const store = createOAuthAuthorizationStore({});
  assert.deepEqual(store.validateRequest(request, client).scopes, ["offline_access", "browser.sessions.read", "browser.sessions.create"]);
  assert.throws(() => store.validateRequest({ ...request, redirectUri: "https://client.example/callback/" }, client), /invalid_redirect_uri/);
  assert.throws(() => store.validateRequest({ ...request, state: "" }, client), /invalid_state/);
  assert.throws(() => store.validateRequest({ ...request, codeChallengeMethod: "plain" }, client), /invalid_code_challenge/);
  assert.throws(() => store.validateRequest({ ...request, scope: "browser.sessions.read admin:*" }, client), /invalid_scope/);
  assert.throws(() => store.validateRequest({ ...request, scope: "offline_access browser.sessions.read" }, { ...client, allowed_scopes: ["browser.sessions.read"] }), /invalid_scope/);
  assert.throws(() => store.validateRequest({ ...request, resource: "https://other.example/mcp" }, client), /invalid_target/);
});

test("rejects inactive clients and unsupported response types", () => {
  const store = createOAuthAuthorizationStore({});
  assert.throws(() => store.validateRequest(request, { ...client, status: "disabled" }), /invalid_client/);
  assert.throws(() => store.validateRequest({ ...request, responseType: "token" }, client), /unsupported_response_type/);
});
