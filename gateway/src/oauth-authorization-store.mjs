import { createHash, randomBytes } from "node:crypto";
import { isSupportedOAuthScope } from "./oauth-scopes.mjs";

const authorizationCodeLifetimeSeconds = 300;
const pendingAuthorizationLifetimeSeconds = 600;
function hash(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function validResource(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const uri = new URL(value);
    return uri.protocol === "https:" && !uri.username && !uri.password && !uri.search && !uri.hash;
  } catch { return false; }
}

function validateAuthorizationRequest(input, client) {
  if (input.responseType !== "code") throw new Error("unsupported_response_type");
  if (typeof input.redirectUri !== "string" || !client.redirect_uris.includes(input.redirectUri)) {
    throw new Error("invalid_redirect_uri");
  }
  if (typeof input.state !== "string" || input.state.length < 16 || input.state.length > 512) {
    throw new Error("invalid_state");
  }
  if (typeof input.codeChallenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(input.codeChallenge)
      || input.codeChallengeMethod !== "S256") {
    throw new Error("invalid_code_challenge");
  }
  const scopes = [...new Set(String(input.scope ?? "").split(" ").filter(Boolean))];
  if (!scopes.length || scopes.some(scope => !isSupportedOAuthScope(scope) || !client.allowed_scopes.includes(scope))) {
    throw new Error("invalid_scope");
  }
  if (!validResource(input.resource) || !client.allowed_resources.includes(input.resource)) {
    throw new Error("invalid_target");
  }
  if (input.nonce !== undefined && (typeof input.nonce !== "string" || input.nonce.length > 512)) {
    throw new Error("invalid_request");
  }
  return { scopes, redirectUri: input.redirectUri, state: input.state, codeChallenge: input.codeChallenge, nonce: input.nonce ?? null, resource: input.resource };
}

export function createOAuthAuthorizationStore(pool) {
  return {
    async getActiveClient(clientId) {
      const result = await pool.query(
        "SELECT id, client_name, client_type, redirect_uris, allowed_scopes, allowed_resources, status FROM oauth_clients WHERE id = $1 AND status = 'active'",
        [clientId]
      );
      return result.rows[0] ?? null;
    },

    validateRequest(input, client) {
      if (!client || client.status !== "active") throw new Error("invalid_client");
      return validateAuthorizationRequest(input, client);
    },

    async createPendingAuthorization({ userId, clientId, request }) {
      const requestId = randomBytes(32).toString("base64url");
      await pool.query(
        `INSERT INTO oauth_pending_authorizations
          (request_hash, user_id, client_id, redirect_uri, state, scopes, resource,
           code_challenge, nonce, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + ($10 * interval '1 second'))`,
        [hash(requestId), userId, clientId, request.redirectUri, request.state,
          request.scopes, request.resource, request.codeChallenge, request.nonce,
          pendingAuthorizationLifetimeSeconds]
      );
      return requestId;
    },

    async completeConsent({ requestId, userId, decision }) {
      if (typeof requestId !== "string" || !requestId || !["approve", "deny"].includes(decision)) {
        throw new Error("invalid_consent_request");
      }
      const connection = await pool.connect();
      try {
        await connection.query("BEGIN");
        const selected = await connection.query(
          `SELECT p.client_id, p.redirect_uri, p.state, p.scopes, p.resource,
                  p.code_challenge, p.nonce, p.expires_at, p.consumed_at,
                  c.status AS client_status, u.status AS user_status
           FROM oauth_pending_authorizations p
           JOIN oauth_clients c ON c.id = p.client_id
           JOIN app_users u ON u.id = p.user_id
           WHERE p.request_hash = $1 AND p.user_id = $2
           FOR UPDATE OF p, c, u`,
          [hash(requestId), userId]
        );
        const pending = selected.rows[0];
        if (!pending || pending.consumed_at || new Date(pending.expires_at).getTime() <= Date.now()
            || pending.client_status !== "active" || pending.user_status !== "active") {
          throw new Error("invalid_consent_request");
        }
        const consumed = await connection.query(
          "UPDATE oauth_pending_authorizations SET consumed_at = now() WHERE request_hash = $1 AND consumed_at IS NULL",
          [hash(requestId)]
        );
        if (consumed.rowCount !== 1) throw new Error("invalid_consent_request");

        if (decision === "deny") {
          await connection.query(
            "INSERT INTO security_audit_events (actor_user_id, client_id, event_type, subject_type, subject_id, outcome) VALUES ($1, $2, 'oauth.consent.denied', 'oauth_consent', $2, 'denied')",
            [userId, pending.client_id]
          );
          await connection.query("COMMIT");
          return { decision, redirectUri: pending.redirect_uri, state: pending.state };
        }

        await connection.query(
          `INSERT INTO oauth_consents (user_id, client_id, scopes, granted_at, revoked_at)
           VALUES ($1, $2, $3, now(), NULL)
           ON CONFLICT (user_id, client_id) DO UPDATE
             SET scopes = EXCLUDED.scopes, granted_at = now(), revoked_at = NULL`,
          [userId, pending.client_id, pending.scopes]
        );
        await connection.query(
          "INSERT INTO security_audit_events (actor_user_id, client_id, event_type, subject_type, subject_id, outcome, metadata) VALUES ($1, $2, 'oauth.consent.granted', 'oauth_consent', $2, 'success', $3::jsonb)",
          [userId, pending.client_id, JSON.stringify({ scopes: pending.scopes })]
        );
        const code = randomBytes(32).toString("base64url");
        await connection.query(
          `INSERT INTO oauth_authorization_codes
            (code_hash, client_id, user_id, redirect_uri, scopes, resource,
             code_challenge, code_challenge_method, nonce, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'S256', $8, now() + ($9 * interval '1 second'))`,
          [hash(code), pending.client_id, userId, pending.redirect_uri, pending.scopes,
            pending.resource, pending.code_challenge, pending.nonce, authorizationCodeLifetimeSeconds]
        );
        await connection.query("COMMIT");
        return { decision, redirectUri: pending.redirect_uri, state: pending.state, code };
      } catch (error) {
        await connection.query("ROLLBACK");
        throw error;
      } finally { connection.release(); }
    }
  };
}
