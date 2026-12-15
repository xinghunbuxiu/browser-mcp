import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createOAuthTokenStore } from "./oauth-token-store.mjs";

const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");

function poolFor(scopes) {
  const statements = [];
  return {
    statements,
    async connect() {
      return {
        async query(sql) {
          statements.push(sql);
          if (sql.includes("SELECT ac.client_id")) {
            return {
              rows: [{
                client_id: "client-id",
                user_id: "user-id",
                redirect_uri: "https://client.example/callback",
                scopes,
                resource: "https://browser.example/mcp",
                code_challenge: challenge,
                code_challenge_method: "S256",
                expires_at: new Date(Date.now() + 60_000).toISOString(),
                consumed_at: null,
                client_status: "active",
                user_status: "active"
              }]
            };
          }
          if (sql.includes("UPDATE oauth_authorization_codes")) return { rowCount: 1, rows: [] };
          return { rowCount: 1, rows: [] };
        },
        release() {}
      };
    }
  };
}

async function exchange(scopes) {
  const pool = poolFor(scopes);
  const tokens = await createOAuthTokenStore(pool).exchangeAuthorizationCode({
    code: "one-time-code",
    clientId: "client-id",
    redirectUri: "https://client.example/callback",
    codeVerifier: verifier,
    resource: "https://browser.example/mcp"
  });
  return { pool, tokens };
}

test("issues a refresh token only when offline_access was granted", async () => {
  const { pool, tokens } = await exchange(["browser.sessions.read"]);
  assert.equal(typeof tokens.access_token, "string");
  assert.equal(Object.hasOwn(tokens, "refresh_token"), false);
  assert.equal(pool.statements.some(sql => sql.includes("INSERT INTO oauth_refresh_tokens")), false);
});

test("issues and persists a refresh token when offline_access was granted", async () => {
  const { pool, tokens } = await exchange(["offline_access", "browser.sessions.read"]);
  assert.equal(typeof tokens.access_token, "string");
  assert.equal(typeof tokens.refresh_token, "string");
  assert.equal(pool.statements.some(sql => sql.includes("INSERT INTO oauth_refresh_tokens")), true);
});
