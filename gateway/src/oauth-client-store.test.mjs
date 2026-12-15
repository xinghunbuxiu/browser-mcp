import test from "node:test";
import assert from "node:assert/strict";
import { createOAuthClientStore } from "./oauth-client-store.mjs";

function fakePool() {
  const calls = [];
  return {
    calls,
    async query(sql, values) { calls.push({ sql, values }); return { rows: [], rowCount: 0 }; },
    async connect() {
      return {
        async query(sql, values) {
          calls.push({ sql, values });
          if (sql.includes("ON CONFLICT (id) DO NOTHING")) {
            return { rows: [{ id: values[0], client_name: values[1], client_type: "public", redirect_uris: JSON.parse(values[2]), allowed_scopes: values[3], allowed_resources: values[4], token_endpoint_auth_method: "none", status: "active" }], rowCount: 1 };
          }
          if (sql.includes("RETURNING id, client_name, client_type, redirect_uris")) {
            return { rows: [{ id: values[0], client_name: values[1], client_type: values[2], status: "active" }], rowCount: 1 };
          }
          if (sql.includes("UPDATE oauth_clients")) return { rows: [{ id: values[0], status: values[1] }], rowCount: 1 };
          return { rows: [], rowCount: 1 };
        },
        release() {}
      };
    }
  };
}

const valid = {
  clientName: "Lixh MCP",
  clientType: "public",
  redirectUris: ["https://client.example/callback"],
  allowedScopes: ["browser.sessions.read", "browser.sessions.create"],
  allowedResources: ["https://browser.example/mcp"]
};

test("registers public clients without issuing a client secret", async () => {
  const pool = fakePool();
  const result = await createOAuthClientStore(pool).create(valid, "admin-id");
  assert.match(result.client.id, /^lixh_[A-Za-z0-9_-]+$/);
  assert.equal(result.clientSecret, null);
  assert.ok(pool.calls.some(call => call.sql.includes("oauth.client.created")));
});

test("issues confidential client secret once and stores only its hash", async () => {
  const pool = fakePool();
  const result = await createOAuthClientStore(pool).create({ ...valid, clientType: "confidential" }, "admin-id");
  assert.equal(typeof result.clientSecret, "string");
  const insert = pool.calls.find(call => call.sql.includes("INSERT INTO oauth_clients"));
  assert.ok(Buffer.isBuffer(insert.values[7]));
  assert.notEqual(insert.values[7].toString("base64url"), result.clientSecret);
});

test("rejects wildcard, insecure remote and unsupported redirect URIs", async () => {
  const store = createOAuthClientStore(fakePool());
  await assert.rejects(store.create({ ...valid, redirectUris: ["https://*.example/cb"] }, "admin"), /prohibited/);
  await assert.rejects(store.create({ ...valid, redirectUris: ["http://client.example/cb"] }, "admin"), /HTTPS/);
  await assert.rejects(store.create({ ...valid, redirectUris: ["https://client.example/cb#fragment"] }, "admin"), /prohibited/);
});

test("rejects unknown scopes and non-HTTPS resource audiences", async () => {
  const store = createOAuthClientStore(fakePool());
  await assert.rejects(store.create({ ...valid, allowedScopes: ["admin:*"] }, "admin"), /Unsupported OAuth scope/);
  await assert.rejects(store.create({ ...valid, allowedResources: ["http://browser.example/mcp"] }, "admin"), /HTTPS/);
});

test("registers a CIMD public client with the configured resource and supported scopes", async () => {
  const pool = fakePool();
  const clientId = "https://chatgpt.com/oauth/client.json";
  const result = await createOAuthClientStore(pool).registerCimdClient({
    clientId,
    clientName: "ChatGPT",
    redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"]
  }, "https://browser.example/mcp");
  assert.equal(result.id, clientId);
  assert.equal(result.client_type, "public");
  const insert = pool.calls.find(call => call.sql.includes("ON CONFLICT (id) DO NOTHING"));
  assert.equal(insert.values[0], clientId);
  assert.ok(insert.values[3].includes("offline_access"));
  assert.deepEqual(insert.values[4], ["https://browser.example/mcp"]);
  assert.ok(pool.calls.some(call => call.sql.includes("oauth.client.cimd_registered")));
});

test("disabling a client revokes its active grants and tokens", async () => {
  const pool = fakePool();
  const result = await createOAuthClientStore(pool).setStatus("client-id", "disabled", "admin-id");
  assert.equal(result.status, "disabled");
  assert.equal(pool.calls.filter(call => call.sql.includes("SET revoked_at = now()")).length, 3);
});
