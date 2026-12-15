import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const accessTokenLifetimeSeconds = 15 * 60;
const refreshTokenLifetimeSeconds = 30 * 24 * 60 * 60;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;

function digest(value) {
  return createHash("sha256").update(value, "utf8").digest();
}
function pkceChallenge(verifier) {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}
function verifyPkce(verifier, challenge) {
  if (typeof verifier !== "string" || !verifierPattern.test(verifier)) return false;
  const actual = Buffer.from(pkceChallenge(verifier), "ascii");
  const expected = Buffer.from(challenge, "ascii");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function newOpaqueToken() {
  return randomBytes(32).toString("base64url");
}
function invalidGrant() {
  return new Error("invalid_grant");
}

async function insertTokenPair(connection, grant, familyId) {
  const accessToken = newOpaqueToken();
  const refreshToken = grant.scopes.includes("offline_access") ? newOpaqueToken() : null;
  await connection.query(
    `INSERT INTO oauth_access_tokens
      (token_hash, family_id, client_id, user_id, scopes, resource, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + ($7 * interval '1 second'))`,
    [digest(accessToken), familyId, grant.client_id, grant.user_id, grant.scopes, grant.resource, accessTokenLifetimeSeconds]
  );
  if (refreshToken) {
    await connection.query(
      `INSERT INTO oauth_refresh_tokens
        (token_hash, family_id, client_id, user_id, scopes, resource, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + ($7 * interval '1 second'))`,
      [digest(refreshToken), familyId, grant.client_id, grant.user_id, grant.scopes, grant.resource, refreshTokenLifetimeSeconds]
    );
  }
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: accessTokenLifetimeSeconds,
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    scope: grant.scopes.join(" "),
    resource: grant.resource
  };
}

export function createOAuthTokenStore(pool) {
  return {
    async authenticateClient({ clientId, clientSecret = null, authenticationMethod = "none" }) {
      if (typeof clientId !== "string" || !clientId) throw new Error("invalid_client");
      const result = await pool.query(
        "SELECT id, client_type, token_endpoint_auth_method, client_secret_hash, status FROM oauth_clients WHERE id = $1",
        [clientId]
      );
      const client = result.rows[0];
      if (!client || client.status !== "active") throw new Error("invalid_client");
      if (client.client_type === "public") {
        if (authenticationMethod !== "none" || clientSecret !== null || client.token_endpoint_auth_method !== "none") {
          throw new Error("invalid_client");
        }
        return { id: client.id, type: client.client_type };
      }
      if (client.client_type !== "confidential" || authenticationMethod !== "client_secret_basic"
          || typeof clientSecret !== "string" || !Buffer.isBuffer(client.client_secret_hash)) {
        throw new Error("invalid_client");
      }
      const supplied = digest(clientSecret);
      if (supplied.length !== client.client_secret_hash.length
          || !timingSafeEqual(supplied, client.client_secret_hash)) throw new Error("invalid_client");
      return { id: client.id, type: client.client_type };
    },

    async exchangeAuthorizationCode({ code, clientId, redirectUri, codeVerifier, resource }) {
      if (typeof code !== "string" || !code || typeof redirectUri !== "string") throw invalidGrant();
      const connection = await pool.connect();
      try {
        await connection.query("BEGIN");
        const selected = await connection.query(
          `SELECT ac.client_id, ac.user_id, ac.redirect_uri, ac.scopes, ac.resource,
                  ac.code_challenge, ac.code_challenge_method, ac.expires_at, ac.consumed_at,
                  c.status AS client_status, u.status AS user_status
           FROM oauth_authorization_codes ac
           JOIN oauth_clients c ON c.id = ac.client_id
           JOIN app_users u ON u.id = ac.user_id
           WHERE ac.code_hash = $1 AND ac.client_id = $2
           FOR UPDATE OF ac, c, u`,
          [digest(code), clientId]
        );
        const grant = selected.rows[0];
        if (!grant || grant.consumed_at || new Date(grant.expires_at).getTime() <= Date.now()
            || grant.client_status !== "active" || grant.user_status !== "active"
            || grant.redirect_uri !== redirectUri || grant.resource !== resource || grant.code_challenge_method !== "S256"
            || !verifyPkce(codeVerifier, grant.code_challenge)) throw invalidGrant();
        const consumed = await connection.query(
          "UPDATE oauth_authorization_codes SET consumed_at = now() WHERE code_hash = $1 AND consumed_at IS NULL",
          [digest(code)]
        );
        if (consumed.rowCount !== 1) throw invalidGrant();
        const tokens = await insertTokenPair(connection, grant, randomUUID());
        await connection.query("COMMIT");
        return tokens;
      } catch (error) {
        await connection.query("ROLLBACK");
        throw error;
      } finally { connection.release(); }
    },

    async rotateRefreshToken({ refreshToken, clientId, resource }) {
      if (typeof refreshToken !== "string" || !refreshToken) throw invalidGrant();
      const connection = await pool.connect();
      try {
        await connection.query("BEGIN");
        const selected = await connection.query(
          `SELECT rt.token_hash, rt.family_id, rt.client_id, rt.user_id, rt.scopes, rt.resource,
                  rt.expires_at, rt.consumed_at, rt.revoked_at,
                  c.status AS client_status, u.status AS user_status
           FROM oauth_refresh_tokens rt
           JOIN oauth_clients c ON c.id = rt.client_id
           JOIN app_users u ON u.id = rt.user_id
           WHERE rt.token_hash = $1 AND rt.client_id = $2
           FOR UPDATE OF rt, c, u`,
          [digest(refreshToken), clientId]
        );
        const grant = selected.rows[0];
        if (!grant) throw invalidGrant();
        if (grant.consumed_at) {
          await connection.query(
            "UPDATE oauth_refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL",
            [grant.family_id]
          );
          await connection.query(
            "UPDATE oauth_access_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL",
            [grant.family_id]
          );
          await connection.query(
            "INSERT INTO security_audit_events (client_id, event_type, subject_type, subject_id, outcome, metadata) VALUES ($1, 'oauth.refresh.replay_detected', 'oauth_refresh_family', $2, 'denied', '{}'::jsonb)",
            [clientId, grant.family_id]
          );
          await connection.query("COMMIT");
          return { error: "invalid_grant" };
        }
        if (grant.revoked_at || new Date(grant.expires_at).getTime() <= Date.now()
            || grant.client_status !== "active" || grant.user_status !== "active" || grant.resource !== resource) throw invalidGrant();
        const consumed = await connection.query(
          "UPDATE oauth_refresh_tokens SET consumed_at = now() WHERE token_hash = $1 AND consumed_at IS NULL AND revoked_at IS NULL",
          [digest(refreshToken)]
        );
        if (consumed.rowCount !== 1) throw invalidGrant();
        const tokens = await insertTokenPair(connection, grant, grant.family_id);
        await connection.query("COMMIT");
        return tokens;
      } catch (error) {
        await connection.query("ROLLBACK");
        throw error;
      } finally { connection.release(); }
    },

    async revoke({ token, clientId }) {
      if (typeof token !== "string" || !token) return;
      const tokenHash = digest(token);
      const connection = await pool.connect();
      try {
        await connection.query("BEGIN");
        const access = await connection.query(
          "UPDATE oauth_access_tokens SET revoked_at = now() WHERE token_hash = $1 AND client_id = $2 AND revoked_at IS NULL RETURNING user_id",
          [tokenHash, clientId]
        );
        if (access.rowCount) {
          await connection.query("COMMIT");
          return;
        }
        const refresh = await connection.query(
          "SELECT family_id, user_id FROM oauth_refresh_tokens WHERE token_hash = $1 AND client_id = $2 FOR UPDATE",
          [tokenHash, clientId]
        );
        if (refresh.rowCount) {
          await connection.query(
            "UPDATE oauth_refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL",
            [refresh.rows[0].family_id]
          );
          await connection.query(
            "UPDATE oauth_access_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL",
            [refresh.rows[0].family_id]
          );
        }
        await connection.query("COMMIT");
      } catch (error) {
        await connection.query("ROLLBACK");
        throw error;
      } finally { connection.release(); }
    },

    async authenticateAccessToken({ token, resource, requiredScopes = [] }) {
      if (typeof token !== "string" || !token || typeof resource !== "string") return null;
      const result = await pool.query(
        `SELECT at.user_id, at.client_id, at.scopes, at.resource
         FROM oauth_access_tokens at
         JOIN oauth_clients c ON c.id = at.client_id
         JOIN app_users u ON u.id = at.user_id
         WHERE at.token_hash = $1 AND at.resource = $2
           AND at.revoked_at IS NULL AND at.expires_at > now()
           AND c.status = 'active' AND u.status = 'active'`,
        [digest(token), resource]
      );
      const grant = result.rows[0];
      if (!grant || requiredScopes.some(scope => !grant.scopes.includes(scope))) return null;
      return { userId: grant.user_id, clientId: grant.client_id, scopes: grant.scopes, resource: grant.resource };
    }
  };
}
