import { createHash, randomBytes } from "node:crypto";
import { isSupportedOAuthScope, oauthScopes } from "./oauth-scopes.mjs";

function digest(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function validateRedirectUri(value) {
  if (typeof value !== "string" || value.length > 2048) throw new Error("Invalid redirect URI");
  let uri;
  try { uri = new URL(value); } catch { throw new Error("Redirect URI must be an absolute URI"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(uri.hostname);
  if (uri.protocol !== "https:" && !(uri.protocol === "http:" && loopback)) {
    throw new Error("Redirect URI must use HTTPS; HTTP is permitted only for loopback development");
  }
  if (uri.username || uri.password || uri.hash || value.includes("*")) throw new Error("Redirect URI contains a prohibited component");
  return uri.href;
}

function normalizeInput(input) {
  const name = typeof input.clientName === "string" ? input.clientName.trim() : "";
  if (!name || name.length > 120) throw new Error("Client name must be 1-120 characters");
  if (!["public", "confidential"].includes(input.clientType)) throw new Error("Client type must be public or confidential");
  if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0 || input.redirectUris.length > 20) {
    throw new Error("Provide 1-20 redirect URIs");
  }
  const redirectUris = [...new Set(input.redirectUris.map(validateRedirectUri))];
  if (redirectUris.length !== input.redirectUris.length) throw new Error("Redirect URIs must be unique");
  if (!Array.isArray(input.allowedScopes) || input.allowedScopes.length === 0) throw new Error("At least one scope is required");
  const allowedScopes = [...new Set(input.allowedScopes)];
  if (allowedScopes.some(scope => !isSupportedOAuthScope(scope))) throw new Error("Unsupported OAuth scope");
  if (!Array.isArray(input.allowedResources) || input.allowedResources.length === 0 || input.allowedResources.length > 10) {
    throw new Error("Provide 1-10 resource audiences");
  }
  const allowedResources = [...new Set(input.allowedResources.map(value => {
    if (typeof value !== "string" || value.length > 2048) throw new Error("Invalid resource audience");
    let uri;
    try { uri = new URL(value); } catch { throw new Error("Resource audience must be an absolute HTTPS URI"); }
    if (uri.protocol !== "https:" || uri.username || uri.password || uri.hash || uri.search) {
      throw new Error("Resource audience must be an HTTPS origin or path without credentials, query or fragment");
    }
    return uri.href.replace(/\/$/, "");
  }))];
  if (allowedResources.length !== input.allowedResources.length) throw new Error("Resource audiences must be unique");
  return { name, clientType: input.clientType, redirectUris, allowedScopes, allowedResources };
}

export function createOAuthClientStore(pool) {
  return {
    async list() {
      const result = await pool.query(
        "SELECT id, client_name, client_type, redirect_uris, allowed_scopes, allowed_resources, token_endpoint_auth_method, status, created_at FROM oauth_clients ORDER BY created_at DESC, id"
      );
      return result.rows;
    },

    async create(input, actorUserId) {
      const value = normalizeInput(input);
      const id = "lixh_" + randomBytes(18).toString("base64url");
      const secret = value.clientType === "confidential" ? randomBytes(32).toString("base64url") : null;
      const authMethod = value.clientType === "public" ? "none" : "client_secret_basic";
      const secretHash = secret ? digest(secret) : null;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const inserted = await client.query(
          `INSERT INTO oauth_clients
            (id, client_name, client_type, redirect_uris, grant_types, response_types,
             token_endpoint_auth_method, allowed_scopes, allowed_resources, client_secret_hash)
           VALUES ($1, $2, $3, $4::jsonb, ARRAY['authorization_code','refresh_token'],
             ARRAY['code'], $5, $6, $7, $8)
           RETURNING id, client_name, client_type, redirect_uris, allowed_scopes,
             allowed_resources, token_endpoint_auth_method, status, created_at`,
          [id, value.name, value.clientType, JSON.stringify(value.redirectUris), authMethod,
            value.allowedScopes, value.allowedResources, secretHash]
        );
        await client.query(
          "INSERT INTO security_audit_events (actor_user_id, client_id, event_type, subject_type, subject_id, outcome) VALUES ($1, $2, 'oauth.client.created', 'oauth_client', $2, 'success')",
          [actorUserId, id]
        );
        await client.query("COMMIT");
        return { client: inserted.rows[0], clientSecret: secret };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async registerDynamicClient(metadata, resourceAudience) {
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw new Error("Invalid client metadata");
      const grantTypes = metadata.grant_types ?? ["authorization_code"];
      const responseTypes = metadata.response_types ?? ["code"];
      if (!Array.isArray(grantTypes) || grantTypes.length === 0 || grantTypes.length > 2
          || grantTypes.some(value => !["authorization_code", "refresh_token"].includes(value))
          || !grantTypes.includes("authorization_code") || new Set(grantTypes).size !== grantTypes.length) {
        throw new Error("Unsupported grant types");
      }
      if (!Array.isArray(responseTypes) || responseTypes.length !== 1 || responseTypes[0] !== "code") throw new Error("Unsupported response types");
      if (metadata.token_endpoint_auth_method !== "none") throw new Error("Only public clients using token_endpoint_auth_method none are supported");
      if (metadata.application_type !== undefined && !["native", "web"].includes(metadata.application_type)) throw new Error("Unsupported application type");
      const requestedScopes = metadata.scope === undefined ? [...oauthScopes]
        : typeof metadata.scope === "string" ? [...new Set(metadata.scope.split(" ").filter(Boolean))] : null;
      if (!requestedScopes || requestedScopes.length === 0 || requestedScopes.some(scope => !isSupportedOAuthScope(scope))) throw new Error("Unsupported scope");
      const value = normalizeInput({ clientName: metadata.client_name ?? "MCP Client", clientType: "public", redirectUris: metadata.redirect_uris, allowedScopes: requestedScopes, allowedResources: [resourceAudience] });
      const id = "lixh_" + randomBytes(18).toString("base64url");
      const connection = await pool.connect();
      try {
        await connection.query("BEGIN");
        const inserted = await connection.query(
          `INSERT INTO oauth_clients
            (id, client_name, client_type, redirect_uris, grant_types, response_types, token_endpoint_auth_method, allowed_scopes, allowed_resources, client_secret_hash)
           VALUES ($1, $2, 'public', $3::jsonb, $4, $5, 'none', $6, $7, NULL)
           RETURNING id, client_name, client_type, redirect_uris, grant_types, response_types, token_endpoint_auth_method, allowed_scopes, allowed_resources, status, created_at`,
          [id, value.name, JSON.stringify(value.redirectUris), grantTypes, responseTypes, value.allowedScopes, value.allowedResources]
        );
        await connection.query(
          "INSERT INTO security_audit_events (client_id, event_type, subject_type, subject_id, outcome, metadata) VALUES ($1, 'oauth.client.dcr_registered', 'oauth_client', $1, 'success', $2::jsonb)",
          [id, JSON.stringify({ registration_method: "dcr", application_type: metadata.application_type ?? "web" })]
        );
        await connection.query("COMMIT");
        return inserted.rows[0];
      } catch (error) { await connection.query("ROLLBACK"); throw error; }
      finally { connection.release(); }
    },
    async registerCimdClient(metadata, resourceAudience) {
      if (typeof metadata?.clientId !== "string" || metadata.clientId.length > 2048) {
        throw new Error("Invalid CIMD client identifier");
      }
      const value = normalizeInput({
        clientName: metadata.clientName,
        clientType: "public",
        redirectUris: metadata.redirectUris,
        allowedScopes: oauthScopes,
        allowedResources: [resourceAudience]
      });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const inserted = await client.query(
          `INSERT INTO oauth_clients
            (id, client_name, client_type, redirect_uris, grant_types, response_types,
             token_endpoint_auth_method, allowed_scopes, allowed_resources, client_secret_hash)
           VALUES ($1, $2, 'public', $3::jsonb, ARRAY['authorization_code','refresh_token'],
             ARRAY['code'], 'none', $4, $5, NULL)
           ON CONFLICT (id) DO NOTHING
           RETURNING id, client_name, client_type, redirect_uris, allowed_scopes,
             allowed_resources, token_endpoint_auth_method, status, created_at`,
          [metadata.clientId, value.name, JSON.stringify(value.redirectUris), value.allowedScopes, value.allowedResources]
        );
        let record = inserted.rows[0];
        if (!record) {
          const existing = await client.query(
            `SELECT id, client_name, client_type, redirect_uris, allowed_scopes,
                    allowed_resources, token_endpoint_auth_method, status, created_at
             FROM oauth_clients WHERE id = $1 FOR UPDATE`,
            [metadata.clientId]
          );
          record = existing.rows[0];
          const same = record && record.status === "active" && record.client_type === "public"
            && record.token_endpoint_auth_method === "none" && record.client_name === value.name
            && JSON.stringify(record.redirect_uris) === JSON.stringify(value.redirectUris)
            && JSON.stringify(record.allowed_scopes) === JSON.stringify(value.allowedScopes)
            && JSON.stringify(record.allowed_resources) === JSON.stringify(value.allowedResources);
          if (!same) throw new Error("CIMD client conflicts with an existing OAuth Client");
        } else {
          await client.query(
            "INSERT INTO security_audit_events (client_id, event_type, subject_type, subject_id, outcome, metadata) VALUES ($1, 'oauth.client.cimd_registered', 'oauth_client', $1, 'success', $2::jsonb)",
            [metadata.clientId, JSON.stringify({ registration_method: "cimd", metadata_document_uri: metadata.clientId })]
          );
        }
        await client.query("COMMIT");
        return record;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async setStatus(clientId, status, actorUserId) {
      if (!["active", "disabled"].includes(status)) throw new Error("Invalid OAuth client status");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const updated = await client.query(
          "UPDATE oauth_clients SET status = $2 WHERE id = $1 RETURNING id, client_name, client_type, status",
          [clientId, status]
        );
        if (!updated.rowCount) {
          await client.query("ROLLBACK");
          return null;
        }
        if (status === "disabled") {
          await client.query(
            "UPDATE oauth_access_tokens SET revoked_at = now() WHERE client_id = $1 AND revoked_at IS NULL",
            [clientId]
          );
          await client.query(
            "UPDATE oauth_refresh_tokens SET revoked_at = now() WHERE client_id = $1 AND revoked_at IS NULL",
            [clientId]
          );
          await client.query(
            "UPDATE oauth_consents SET revoked_at = now() WHERE client_id = $1 AND revoked_at IS NULL",
            [clientId]
          );
        }
        await client.query(
          "INSERT INTO security_audit_events (actor_user_id, client_id, event_type, subject_type, subject_id, outcome, metadata) VALUES ($1, $2, 'oauth.client.status_changed', 'oauth_client', $2, 'success', $3::jsonb)",
          [actorUserId, clientId, JSON.stringify({ status })]
        );
        await client.query("COMMIT");
        return updated.rows[0];
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
  };
}
