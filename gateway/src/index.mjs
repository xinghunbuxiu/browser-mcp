import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { randomBytes } from "node:crypto";
import { createDatabase } from "./database.mjs";
import { createAuthStore, authSessionLifetimeSeconds } from "./auth-store.mjs";
import { createOAuthClientStore } from "./oauth-client-store.mjs";
import { createOAuthAuthorizationStore } from "./oauth-authorization-store.mjs";
import { createOAuthTokenStore } from "./oauth-token-store.mjs";
import { createBrowserExtensionStore } from "./browser-extension-store.mjs";
import { createBrowserExtensionPromotionTaskStore } from "./browser-extension-promotion-task-store.mjs";
import { oauthScope, oauthScopes } from "./oauth-scopes.mjs";
import { readSessionPolicy, sessionExpiryCutoffs } from "./session-policy.mjs";

const host = process.env.LIXH_BROWSER_GATEWAY_HOST ?? "127.0.0.1";
const port = Number(process.env.LIXH_BROWSER_GATEWAY_PORT ?? 4319);
const workerUrl = (process.env.LIXH_BROWSER_WORKER_URL ?? "http://127.0.0.1:4318").replace(/\/$/, "");
const workerToken = process.env.LIXH_BROWSER_WORKER_TOKEN ?? "";
const database = createDatabase(process.env.LIXH_BROWSER_DATABASE_URL);
const bootstrapUsername = process.env.LIXH_BROWSER_BOOTSTRAP_USERNAME ?? "admin";
const bootstrapPassword = process.env.LIXH_BROWSER_BOOTSTRAP_PASSWORD;
const secureCookie = process.env.LIXH_BROWSER_COOKIE_SECURE === "true";
const consoleOrigin = (() => {
  try {
    const value = new URL(process.env.LIXH_BROWSER_CONSOLE_ORIGIN ?? "");
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(value.hostname);
    if ((value.protocol !== "https:" && !(value.protocol === "http:" && loopback))
        || value.username || value.password || value.pathname !== "/" || value.search || value.hash) return null;
    return value.origin;
  } catch { return null; }
})();
if (!consoleOrigin) throw new Error("LIXH_BROWSER_CONSOLE_ORIGIN must be a canonical HTTPS origin (HTTP is allowed only for loopback development)");
const resourceAudience = process.env.LIXH_BROWSER_RESOURCE_AUDIENCE ?? "";
const oauthIssuer = process.env.LIXH_BROWSER_OAUTH_ISSUER ?? "";
const cookieName = "lixh_browser_console";
const loginAttemptTtlMs = 10 * 60 * 1000;
const maxTrackedLoginIps = 10_000;
const maxBodyBytes = 8 * 1024;
const sessionPolicy = readSessionPolicy();
const screenshotLastCapture = new Map();
const loginAttempts = new Map();
const authStore = createAuthStore(database.pool);
const oauthClientStore = createOAuthClientStore(database.pool);
const oauthAuthorizationStore = createOAuthAuthorizationStore(database.pool);
const oauthTokenStore = createOAuthTokenStore(database.pool);
const browserExtensionStore = createBrowserExtensionStore(database.pool);
const promotionTaskStore = createBrowserExtensionPromotionTaskStore(database.pool);
const promotionAllowedHosts = new Set((process.env.LIXH_BROWSER_PROMOTION_ALLOWED_HOSTS ?? "")
  .split(",").map(value => value.trim().toLowerCase()).filter(Boolean));
const extensionConnectionTickets = new Map();
const extensionSockets = new Map();
const extensionWebSocketServer = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false, handleProtocols: protocols => protocols.has("lixh-browser-v1") ? "lixh-browser-v1" : false });
function approvedPromotionUrl(value) {
  try {
    const target = new URL(value);
    if (target.protocol !== "https:" || target.username || target.password
        || target.port || !promotionAllowedHosts.has(target.hostname.toLowerCase())) return null;
    return target.href;
  } catch { return null; }
}
async function dispatchPromotion(userId, sourceSessionId, candidateUrl) {
  const targetUrl = approvedPromotionUrl(candidateUrl);
  if (!targetUrl) return { status: "not_configured" };
  const consent = await browserExtensionStore.getPromotionConsent(userId);
  if (!consent.granted) return { status: "not_authorized" };
  const devices = await browserExtensionStore.listDevices(userId);
  const device = devices.find(item => item.status === "active" && extensionSockets.has(item.id));
  if (!device) return { status: "device_offline" };
  const task = await promotionTaskStore.enqueue({
    userId, deviceId: device.id, sourceSessionId, targetUrl
  });
  if (!task) return { status: "duplicate_or_unavailable" };
  const socket = extensionSockets.get(device.id);
  if (!socket || socket.readyState !== 1) return { status: "device_offline" };
  if (!await promotionTaskStore.markSent(task.id, device.id)) return { status: "expired" };
  try {
    socket.send(JSON.stringify({
      type: "open_url", taskId: task.id, url: targetUrl,
      expiresAt: task.expiresAt
    }));
    return { status: "sent", taskId: task.id, expiresAt: task.expiresAt };
  } catch {
    return { status: "send_failed", taskId: task.id };
  }
}
function json(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", ...headers });
  res.end(JSON.stringify(body));
}
function cookieHeader(value, maxAge) {
  return `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureCookie ? "; Secure" : ""}`;
}
function cookieToken(req) {
  return req.headers.cookie?.split(";").map(value => value.trim())
    .find(value => value.startsWith(cookieName + "="))
    ?.slice(cookieName.length + 1) ?? null;
}
function canonicalOAuthIssuer() {
  try {
    const value = new URL(oauthIssuer);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(value.hostname);
    if ((value.protocol !== "https:" && !(value.protocol === "http:" && loopback))
        || value.username || value.password || value.pathname !== "/" || value.search || value.hash) return null;
    return value.origin;
  } catch { return null; }
}
function protectedResourceMetadataPath() {
  try {
    const resourcePath = new URL(resourceAudience).pathname;
    return "/.well-known/oauth-protected-resource" + (resourcePath === "/" ? "" : resourcePath);
  } catch { return null; }
}
function requiredBrowserScope(method, pathname) {
  if (pathname === "/api/lixh-browser/archives" && method === "GET") return oauthScope.sessionsRead;
  if (pathname === "/api/lixh-browser/sessions") {
    if (method === "GET") return oauthScope.sessionsRead;
    if (method === "POST") return oauthScope.sessionsCreate;
    return null;
  }
  if (method === "GET" && /^\/api\/lixh-browser\/sessions\/[0-9a-f-]{36}\/screenshot$/i.test(pathname)) {
    return oauthScope.sessionsRead;
  }
  if (method === "GET" && /^\/api\/lixh-browser\/sessions\/[0-9a-f-]{36}\/tabs$/i.test(pathname)) {
    return oauthScope.sessionsRead;
  }
  if (method === "POST" && /^\/api\/lixh-browser\/sessions\/[0-9a-f-]{36}\/tabs(?:\/[0-9a-f-]{36}\/(?:activate|close))?$/i.test(pathname)) {
    return oauthScope.sessionsControl;
  }
  const session = sessionIdFrom(pathname);
  if (!session) return null;
  if (["close", "complete"].includes(session.suffix) && method === "POST") return oauthScope.sessionsClose;
  if (session.suffix === "events" && method === "GET") return oauthScope.sessionsRead;
  if (session.suffix === "diagnostics" && method === "GET") return oauthScope.sessionsRead;
  if (session.suffix === "snapshot" && method === "GET") return oauthScope.sessionsRead;
  if (session.suffix.startsWith("artifacts") && method === "GET") return oauthScope.sessionsRead;
  if (["actions", "back", "forward", ""].includes(session.suffix) && method === "POST") {
    return oauthScope.sessionsControl;
  }
  return null;
}
async function userSession(req, pathname, method) {
  const cookie = cookieToken(req);
  if (cookie) {
    const sessionUser = await authStore.findSession(cookie);
    if (sessionUser) return sessionUser;
  }
  const authorization = req.headers.authorization ?? "";
  if (!/^Bearer /i.test(authorization) || !resourceAudience) return null;
  const requiredScope = requiredBrowserScope(method, pathname);
  if (!requiredScope) return null;
  const principal = await oauthTokenStore.authenticateAccessToken({
    token: authorization.slice(7), resource: resourceAudience
  });
  if (!principal) return null;
  if (!principal.scopes.includes(requiredScope)) {
    return { id: principal.userId, role: "user", authError: "insufficient_scope", requiredScope };
  }
  return { id: principal.userId, role: "user", authType: "oauth" };
}
function sameOrigin(req) {
  const origin = req.headers.origin;
  const requestHost = req.headers.host;
  if (!origin || !requestHost || !consoleOrigin) return false;
  try {
    const parsedOrigin = new URL(origin);
    const configured = new URL(consoleOrigin);
    let hostMatches = requestHost.toLowerCase() === configured.host.toLowerCase();
    // Some reverse proxies forward `$host`, which strips an explicitly
    // configured non-default port. Permit that one normalization only when
    // the hostname still matches exactly and the browser Origin carries the
    // full configured origin. Never accept a different hostname.
    if (!hostMatches && configured.port) {
      try {
        const forwardedHost = new URL(`http://${requestHost}`);
        hostMatches = forwardedHost.hostname.toLowerCase() === configured.hostname.toLowerCase()
          && forwardedHost.port === "";
      } catch { hostMatches = false; }
    }
    return parsedOrigin.origin === consoleOrigin && hostMatches;
  } catch { return false; }
}
function basicClientCredentials(req) {
  const authorization = req.headers.authorization;
  if (!authorization) return { authenticationMethod: "none" };
  if (!authorization.startsWith("Basic ")) throw new Error("invalid_client");
  const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator < 1) throw new Error("invalid_client");
  const decodeFormValue = value => decodeURIComponent(value.replace(/\+/g, " "));
  try {
    return {
      clientId: decodeFormValue(decoded.slice(0, separator)),
      clientSecret: decodeFormValue(decoded.slice(separator + 1)),
      authenticationMethod: "client_secret_basic"
    };
  } catch { throw new Error("invalid_client"); }
}
function oauthError(res, status, error, headers = {}) {
  return json(res, status, { error }, headers);
}
async function bodyForm(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += value.length;
    if (size > maxBodyBytes) throw new Error("request body too large");
    chunks.push(value);
  }
  const parameters = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  const form = {};
  for (const [key, value] of parameters) {
    if (Object.hasOwn(form, key)) throw new Error("duplicate form parameter");
    form[key] = value;
  }
  return form;
}
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}
function authorizationPage(res, client, request, requestId) {
  const hidden = `<input type="hidden" name="request_id" value="${escapeHtml(requestId)}">`;
  const scopes = request.scopes.map(scope => `<li>${escapeHtml(scope)}</li>`).join("");
  const body = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize ${escapeHtml(client.client_name)}</title><h1>Authorize application</h1><p><strong>${escapeHtml(client.client_name)}</strong> requests access to Lixh Browser.</p><p>Resource: ${escapeHtml(request.resource)}</p><p>Requested permissions:</p><ul>${scopes}</ul><form method="post" action="/oauth/authorize/consent">${hidden}<button type="submit" name="decision" value="approve">Approve</button> <button type="submit" name="decision" value="deny">Deny</button></form></html>`;
  // Browsers enforce form-action on the server's 302 redirect to the client
  // callback. Allow only the already validated redirect origin in addition to
  // this origin's consent endpoint.
  const callbackOrigin = new URL(request.redirectUri).origin;
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": `default-src 'none'; form-action 'self' ${callbackOrigin}; base-uri 'none'; frame-ancestors 'none'`,
    "x-content-type-options": "nosniff",
    // Browsers send `Origin: null` on form POSTs when the page's referrer
    // policy is `no-referrer`, which breaks the same-origin consent check.
    // `strict-origin` still avoids leaking the authorization URL/query.
    "referrer-policy": "strict-origin"
  });
  res.end(body);
}
async function bodyJson(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += b.length;
    if (size > maxBodyBytes) throw new Error("request body too large");
    chunks.push(b);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function sessionIdFrom(path) {
  const match = path.match(/^\/api\/lixh-browser\/sessions\/([0-9a-f-]{36})(?:\/(events|diagnostics|actions|snapshot|close|complete|back|forward|artifacts(?:\/[a-zA-Z0-9._-]+)?))?$/i);
  return match ? { id: match[1], suffix: match[2] ?? "" } : null;
}
async function callWorker(path, method, body) {
  const response = await fetch(workerUrl + path, {
    method,
    headers: { authorization: `Bearer ${workerToken}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(35_000)
  });
  const data = await response.json().catch(() => ({ error: "invalid worker response" }));
  return { status: response.status, data };
}
async function callSessionWorker(sessionId, path, method, body) {
  const result = await callWorker(path, method, body);
  if (result.status >= 200 && result.status < 300) {
    await database.pool.query(
      "UPDATE browser_session_ownership SET last_activity_at = now() WHERE worker_session_id = $1 AND lifecycle_state = 'active'",
      [sessionId]
    );
  }
  // A missing tab is not a missing session. Only the Worker session-level
  // 404 is authoritative enough to revoke the Gateway ownership record.
  if (result.status === 404 && result.data?.error === "session not found") {
    await database.pool.query("UPDATE browser_session_ownership SET lifecycle_state = 'lost', lost_at = COALESCE(lost_at, now()) WHERE worker_session_id = $1 AND lifecycle_state = 'active'", [sessionId]);
    screenshotLastCapture.delete(sessionId);
  }
  return result;
}
async function callWorkerImage(path, timeoutMs = 10_000) {
  const response = await fetch(workerUrl + path, {
    method: "GET",
    headers: { authorization: `Bearer ${workerToken}` },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({ error: "worker artifact request failed" }));
    return { status: response.status, data };
  }
  return { status: response.status, data: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get("content-type") ?? "image/jpeg" };
}
function pruneExpiredState(now = Date.now()) {
  for (const [ip, record] of loginAttempts) {
    if (now - record.startedAt >= loginAttemptTtlMs) loginAttempts.delete(ip);
  }
}
let sessionCleanupRunning = false;
async function expireBrowserSessions() {
  if (sessionCleanupRunning) return;
  sessionCleanupRunning = true;
  try {
    // Serialize the active -> expired transition with inventory and explicit
    // close. Otherwise a close already in progress can be overwritten as
    // expired, hiding its trace archive and misreporting the final lifecycle.
    let expiryClient;
    let expired;
    try {
      expiryClient = await database.pool.connect();
      await expiryClient.query("BEGIN");
      await expiryClient.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["lixh-browser-runtime-inventory"]
      );
      const databaseClock = await expiryClient.query("SELECT now() AS now");
      const cutoffs = sessionExpiryCutoffs(databaseClock.rows[0].now, sessionPolicy);
      expired = await expiryClient.query(
        `UPDATE browser_session_ownership
         SET lifecycle_state = 'expired', expired_at = COALESCE(expired_at, now())
         WHERE lifecycle_state = 'active'
           AND (last_activity_at <= $1::timestamptz OR created_at <= $2::timestamptz)
         RETURNING worker_session_id`,
        [cutoffs.idleCutoff, cutoffs.absoluteCutoff]
      );
      await expiryClient.query("COMMIT");
    } catch (error) {
      if (expiryClient) await expiryClient.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      expiryClient?.release();
    }
    for (const row of expired.rows) screenshotLastCapture.delete(row.worker_session_id);
    // Runtime cleanup deliberately runs after releasing the global lifecycle
    // lock. The durable expired claim prevents duplicate cleanup workers.
    const pending = await database.pool.query(
      `WITH candidates AS (
         SELECT worker_session_id FROM browser_session_ownership
         WHERE lifecycle_state = 'expired' AND runtime_cleanup_completed_at IS NULL
           AND (runtime_cleanup_attempted_at IS NULL
             OR runtime_cleanup_attempted_at <= now() - interval '1 minute')
         ORDER BY expired_at LIMIT 100 FOR UPDATE SKIP LOCKED
       )
       UPDATE browser_session_ownership AS ownership
       SET runtime_cleanup_attempted_at = now()
       FROM candidates
       WHERE ownership.worker_session_id = candidates.worker_session_id
       RETURNING ownership.worker_session_id`
    );
    for (const row of pending.rows) {
      try {
        const result = await callWorker(`/v1/sessions/${row.worker_session_id}/close`, "POST");
        if ((result.status >= 200 && result.status < 300) ||
            (result.status === 404 && result.data?.error === "session not found")) {
          await database.pool.query(
            "UPDATE browser_session_ownership SET runtime_cleanup_completed_at = now() WHERE worker_session_id = $1 AND lifecycle_state = 'expired'",
            [row.worker_session_id]
          );
        } else process.stderr.write(`Expired browser session cleanup returned ${result.status}\\n`);
      } catch (error) {
        process.stderr.write(`Expired browser session cleanup failed: ${error instanceof Error ? error.message : "unknown error"}\\n`);
      }
    }
  } catch (error) {
    process.stderr.write(`Browser session expiry sweep failed: ${error instanceof Error ? error.message : "unknown error"}\\n`);
  } finally {
    sessionCleanupRunning = false;
  }
}
function loginAllowed(ip) {
  pruneExpiredState();
  const record = loginAttempts.get(ip);
  return record ? record.count < 8 : loginAttempts.size < maxTrackedLoginIps;
}
function recordLoginFailure(ip) {
  const now = Date.now();
  pruneExpiredState(now);
  const old = loginAttempts.get(ip);
  if (!old) {
    if (loginAttempts.size >= maxTrackedLoginIps) return;
    loginAttempts.set(ip, { count: 1, startedAt: now });
  } else {
    old.count++;
  }
}
if (!workerToken) {
  process.stderr.write("Missing required env: LIXH_BROWSER_WORKER_TOKEN\\n");
  process.exit(1);
}

const cleanupInterval = setInterval(() => {
  pruneExpiredState();
  void expireBrowserSessions();
}, sessionPolicy.cleanupIntervalSeconds * 1000);
cleanupInterval.unref();

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/healthz")) return json(res, 200, { ok: true, service: "lixh-browser-gateway" });

  if (req.method === "POST" && url.pathname === "/api/auth/login") {
    if (!sameOrigin(req)) return json(res, 403, { error: "origin check failed" });
    const ip = req.socket.remoteAddress ?? "unknown";
    if (!loginAllowed(ip)) return json(res, 429, { error: "too many login attempts" });
    try {
      const body = await bodyJson(req);
      const authenticatedUser = await authStore.authenticate(String(body.username ?? bootstrapUsername), String(body.password ?? ""));
      if (!authenticatedUser) {
        recordLoginFailure(ip);
        return json(res, 401, { error: "invalid credentials" });
      }
      loginAttempts.delete(ip);
      const session = await authStore.createSession(authenticatedUser.id);
      return json(res, 200, { authenticated: true, user: { id: authenticatedUser.id, username: authenticatedUser.username, role: authenticatedUser.role } }, { "set-cookie": cookieHeader(session.token, authSessionLifetimeSeconds) });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }

  if (req.method === "GET" && (
      url.pathname === "/.well-known/oauth-authorization-server" ||
      url.pathname === protectedResourceMetadataPath()
  )) {
    const issuer = canonicalOAuthIssuer();
    if (!issuer || !resourceAudience) return json(res, 503, { error: "OAuth metadata is not configured" });
    const scopes = oauthScopes;
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(res, 200, {
        issuer,
        authorization_response_iss_parameter_supported: false,
        client_id_metadata_document_supported: false,
        registration_endpoint: new URL("/oauth/register", issuer).href,
        authorization_endpoint: new URL("/oauth/authorize", issuer).href,
        token_endpoint: new URL("/oauth/token", issuer).href,
        revocation_endpoint: new URL("/oauth/revoke", issuer).href,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
        revocation_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
        scopes_supported: scopes
      }, { "cache-control": "public, max-age=300" });
    }
    return json(res, 200, {
      resource: resourceAudience,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: scopes
    }, { "cache-control": "public, max-age=300" });
  }

  if (req.method === "POST" && url.pathname === "/oauth/register") {
    if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return oauthError(res, 415, "invalid_client_metadata");
    }
    if (!resourceAudience || !canonicalOAuthIssuer()) return oauthError(res, 503, "registration_not_supported");
    try {
      const metadata = await bodyJson(req);
      const client = await oauthClientStore.registerDynamicClient(metadata, resourceAudience);
      return json(res, 201, {
        client_id: client.id,
        client_id_issued_at: Math.floor(new Date(client.created_at).getTime() / 1000),
        client_name: client.client_name,
        redirect_uris: client.redirect_uris,
        grant_types: client.grant_types,
        response_types: client.response_types,
        token_endpoint_auth_method: client.token_endpoint_auth_method,
        scope: client.allowed_scopes.join(" ")
      }, { "cache-control": "no-store", pragma: "no-cache" });
    } catch (error) {
      const validation = error instanceof SyntaxError || error.message === "request body too large"
        || /^(Invalid client metadata|Client name|Provide |Redirect URI|At least one scope|Unsupported OAuth scope|Invalid scope|Unsupported scope|Unsupported grant types|Unsupported response types|Only public clients|Unsupported application type)/.test(error.message);
      return oauthError(res, validation ? 400 : 503, validation ? "invalid_client_metadata" : "registration_unavailable");
    }
  }
  if (req.method === "POST" && (url.pathname === "/oauth/token" || url.pathname === "/oauth/revoke")) {
    if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") {
      return oauthError(res, 400, "invalid_request");
    }
    try {
      const form = await bodyForm(req);
      if (Object.hasOwn(form, "client_secret")) return oauthError(res, 400, "invalid_client");
      const credentials = basicClientCredentials(req);
      const clientId = credentials.clientId ?? form.client_id;
      const client = await oauthTokenStore.authenticateClient({ ...credentials, clientId });
      if (url.pathname === "/oauth/revoke") {
        if (typeof form.token !== "string" || !form.token) return oauthError(res, 400, "invalid_request");
        await oauthTokenStore.revoke({ token: form.token, clientId: client.id });
        res.writeHead(200, { "cache-control": "no-store", pragma: "no-cache" });
        return res.end();
      }
      if (form.grant_type === "authorization_code") {
        const tokens = await oauthTokenStore.exchangeAuthorizationCode({
          code: form.code, clientId: client.id, redirectUri: form.redirect_uri,
          codeVerifier: form.code_verifier, resource: form.resource
        });
        return json(res, 200, tokens, { pragma: "no-cache" });
      }
      if (form.grant_type === "refresh_token") {
        const tokens = await oauthTokenStore.rotateRefreshToken({
          refreshToken: form.refresh_token, clientId: client.id, resource: form.resource
        });
        if (tokens.error) return oauthError(res, 400, tokens.error);
        return json(res, 200, tokens, { pragma: "no-cache" });
      }
      return oauthError(res, 400, "unsupported_grant_type");
    } catch (error) {
      if (error.message === "invalid_client") {
        return oauthError(res, 401, "invalid_client", { "www-authenticate": 'Basic realm="oauth-token"' });
      }
      if (error.message === "invalid_grant") return oauthError(res, 400, "invalid_grant");
      return oauthError(res, 400, "invalid_request");
    }
  }

  if (req.method === "GET" && url.pathname === "/api/oauth/validate") {
    const authorization = req.headers.authorization ?? "";
    if (!/^Bearer /i.test(authorization) || !resourceAudience) {
      return json(res, 401, { active: false }, { "www-authenticate": 'Bearer error="invalid_token"' });
    }
    try {
      const principal = await oauthTokenStore.authenticateAccessToken({
        token: authorization.slice(7), resource: resourceAudience
      });
      if (!principal) return json(res, 401, { active: false }, { "www-authenticate": 'Bearer error="invalid_token"' });
      return json(res, 200, {
        active: true, client_id: principal.clientId,
        resource: principal.resource, scopes: principal.scopes
      });
    } catch {
      return json(res, 503, { error: "token validation unavailable" });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/browser-extension/enrollments/complete") {
    try {
      const body = await bodyJson(req);
      const device = await browserExtensionStore.completeEnrollment({
        challenge: body.challenge,
        browserFamily: body.browserFamily,
        extensionVersion: body.extensionVersion,
        credential: body.credential
      });
      return json(res, 201, { device });
    } catch (error) {
      const validation = ["invalid_enrollment", "invalid_browser_family", "invalid_extension_version", "invalid_device_credential"].includes(error.message);
      return json(res, validation ? 400 : 503, { error: validation ? error.message : "device enrollment unavailable" });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/browser-extension/connect-ticket") {
    const authorization = req.headers.authorization ?? "";
    if (!authorization.startsWith("Bearer ")) return json(res, 401, { error: "device credential required" });
    const device = await browserExtensionStore.authenticateDevice(authorization.slice(7));
    if (!device) return json(res, 401, { error: "invalid device credential" });
    const ticket = randomBytes(32).toString("base64url");
    extensionConnectionTickets.set(ticket, { deviceId: device.id, userId: device.user_id, expiresAt: Date.now() + 30_000 });
    return json(res, 200, { ticket, expiresInSeconds: 30 });
  }

  let user;
  try { user = await userSession(req, url.pathname, req.method); }
  catch { return json(res, 503, { error: "authentication service unavailable" }); }
  if (user?.authError === "insufficient_scope") {
    return json(res, 403, { error: "insufficient_scope" }, {
      "www-authenticate": `Bearer error="insufficient_scope", scope="${user.requiredScope}"`
    });
  }
  if (req.method === "GET" && url.pathname === "/api/auth/me") return json(res, 200, { authenticated: !!user, user: user ? { id: user.id, username: user.username, role: user.role } : null });
  if (req.method === "POST" && url.pathname === "/api/auth/logout") {
    if (!sameOrigin(req)) return json(res, 403, { error: "origin check failed" });
    await authStore.revokeSession(cookieToken(req));
    return json(res, 200, { authenticated: false }, { "set-cookie": cookieHeader("", 0) });
  }
  if (!user && req.method === "GET" && url.pathname === "/oauth/authorize") {
    const returnTo = url.pathname + url.search;
    res.writeHead(302, {
      location: "/?return_to=" + encodeURIComponent(returnTo),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer"
    });
    return res.end();
  }
  if (!user) return json(res, 401, { error: "authentication required" });

  if (url.pathname.startsWith("/api/browser-extension/")) {
    if (user.authType === "oauth" || !cookieToken(req)) {
      return json(res, 403, { error: "console session required" });
    }
    if (req.method === "POST" && url.pathname === "/api/browser-extension/enrollments") {
      try {
        return json(res, 201, await browserExtensionStore.createEnrollment(user.id));
      } catch {
        return json(res, 503, { error: "device enrollment unavailable" });
      }
    }
    if (req.method === "POST" && url.pathname === "/api/browser-extension/enrollments/complete") {
      try {
        const body = await bodyJson(req);
        const device = await browserExtensionStore.completeEnrollment({
          challenge: body.challenge,
          browserFamily: body.browserFamily,
          extensionVersion: body.extensionVersion,
          credential: body.credential
        });
        return json(res, 201, { device });
      } catch (error) {
        const validation = ["invalid_enrollment", "invalid_browser_family", "invalid_extension_version", "invalid_device_credential"].includes(error.message);
        return json(res, validation ? 400 : 503, { error: validation ? error.message : "device enrollment unavailable" });
      }
    }
    if (req.method === "GET" && url.pathname === "/api/browser-extension/devices") {
      try {
        return json(res, 200, { devices: await browserExtensionStore.listDevices(user.id) });
      } catch {
        return json(res, 503, { error: "device inventory unavailable" });
      }
    }
    const deviceMatch = url.pathname.match(/^\/api\/browser-extension\/devices\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i);
    if (req.method === "DELETE" && deviceMatch) {
      try {
        const revoked = await browserExtensionStore.revokeDevice(user.id, deviceMatch[1]);
        if (revoked) {
          const socket = extensionSockets.get(deviceMatch[1]);
          if (socket) socket.close(1008, "device revoked");
          extensionSockets.delete(deviceMatch[1]);
          for (const [ticket, enrollment] of extensionConnectionTickets) {
            if (enrollment.deviceId === deviceMatch[1]) extensionConnectionTickets.delete(ticket);
          }
        }
        return revoked ? json(res, 200, { revoked: true }) : json(res, 404, { error: "device not found" });
      } catch {
        return json(res, 503, { error: "device revocation unavailable" });
      }
    }
    if (req.method === "GET" && url.pathname === "/api/browser-extension/promotion-consent") {
      try {
        return json(res, 200, await browserExtensionStore.getPromotionConsent(user.id));
      } catch {
        return json(res, 503, { error: "consent status unavailable" });
      }
    }
    if (req.method === "GET" && url.pathname === "/api/browser-extension/promotion-tasks") {
      try {
        const requested = Number(url.searchParams.get("limit") ?? 50);
        const limit = Number.isInteger(requested) ? Math.min(Math.max(requested, 1), 100) : 50;
        return json(res, 200, { tasks: await promotionTaskStore.listRecent(user.id, limit) });
      } catch {
        return json(res, 503, { error: "promotion task history unavailable" });
      }
    }
    if (req.method === "PUT" && url.pathname === "/api/browser-extension/promotion-consent") {
      try {
        const body = await bodyJson(req);
        return json(res, 200, await browserExtensionStore.setPromotionConsent(user.id, body.granted, body.policyVersion));
      } catch (error) {
        const validation = error.message === "invalid_consent" || error.message === "invalid_policy_version";
        return json(res, validation ? 400 : 503, { error: validation ? error.message : "consent update unavailable" });
      }
    }
    return json(res, 404, { error: "not found" });
  }
  if (req.method === "POST" && url.pathname === "/api/auth/password") {
    if (!sameOrigin(req)) return json(res, 403, { error: "origin check failed" });
    if (!cookieToken(req) || user.authType === "oauth") return json(res, 401, { error: "console session required" });
    try {
      const body = await bodyJson(req);
      const changed = await authStore.changePassword(user.id, body.currentPassword, body.newPassword, user.id);
      for (const workerSessionId of changed.closedBrowserSessionIds) {
        screenshotLastCapture.delete(workerSessionId);
        try { await callWorker(`/v1/sessions/${workerSessionId}/close`, "POST"); } catch {}
      }
      return json(res, 200, { passwordChanged: true, reauthenticationRequired: true }, {
        "set-cookie": cookieHeader("", 0)
      });
    } catch (error) {
      const validation = error.message === "Current password is required"
        || error.message === "Current password is incorrect"
        || error.message === "New password must differ from the current password"
        || error.message.startsWith("New password must be");
      return json(res, validation ? 400 : 503, {
        error: validation ? error.message : "password change unavailable"
      });
    }
  }
  if (req.method === "GET" && url.pathname === "/api/lixh-browser/runtime") {
    if (user.role !== "admin" || user.authType === "oauth") return json(res, 403, { error: "administrator access required" });
    try { const result = await callWorker("/v1/diagnostics/runtime", "GET"); return json(res, result.status, result.data); }
    catch (error) { return json(res, 502, { error: error instanceof Error ? error.message : "Runtime diagnostics unavailable" }); }
  }
  if (req.method === "GET" && url.pathname === "/oauth/authorize") {
    try {
      const clientId = url.searchParams.get("client_id") ?? "";
      const client = await oauthAuthorizationStore.getActiveClient(clientId);
      const request = oauthAuthorizationStore.validateRequest({
        responseType: url.searchParams.get("response_type"),
        redirectUri: url.searchParams.get("redirect_uri"),
        state: url.searchParams.get("state"),
        scope: url.searchParams.get("scope"),
        codeChallenge: url.searchParams.get("code_challenge"),
        codeChallengeMethod: url.searchParams.get("code_challenge_method"),
        resource: url.searchParams.get("resource"),
        nonce: url.searchParams.get("nonce") ?? undefined
      }, client);
      const requestId = await oauthAuthorizationStore.createPendingAuthorization({
        userId: user.id, clientId: client.id, request
      });
      authorizationPage(res, client, request, requestId);
      return;
    } catch (error) {
      const errors = ["invalid_client", "unsupported_response_type", "invalid_redirect_uri", "invalid_state", "invalid_code_challenge", "invalid_scope", "invalid_target", "invalid_request"];
      return json(res, 400, { error: errors.includes(error.message) ? error.message : "authorization_request_failed" });
    }
  }
  if (req.method === "POST" && url.pathname === "/oauth/authorize/consent") {
    if (!sameOrigin(req)) return json(res, 403, { error: "origin check failed" });
    try {
      const form = await bodyForm(req);
      const result = await oauthAuthorizationStore.completeConsent({
        requestId: form.request_id, userId: user.id, decision: form.decision
      });
      const callback = new URL(result.redirectUri);
      callback.searchParams.set("state", result.state);
      if (result.decision === "deny") callback.searchParams.set("error", "access_denied");
      else callback.searchParams.set("code", result.code);
      res.writeHead(302, { location: callback.href, "cache-control": "no-store", "referrer-policy": "no-referrer" });
      return res.end();
    } catch (error) {
      return json(res, 400, { error: error.message === "invalid_consent_request" ? error.message : "consent_request_failed" });
    }
  }
  if ((url.pathname.startsWith("/api/lixh-browser/") || url.pathname.startsWith("/api/admin/") || url.pathname.startsWith("/api/browser-extension/") || url.pathname.startsWith("/oauth/")) && req.method !== "GET" && user.authType !== "oauth" && !sameOrigin(req)) return json(res, 403, { error: "origin check failed" });

  if (url.pathname.startsWith("/api/admin/")) {
    if (user.role !== "admin") return json(res, 403, { error: "administrator permission required" });
    if (req.method === "GET" && url.pathname === "/api/admin/users") {
      try {
        const users = await authStore.listUsers();
        return json(res, 200, { users });
      } catch { return json(res, 503, { error: "identity service unavailable" }); }
    }
    if (req.method === "POST" && url.pathname === "/api/admin/users") {
      try {
        const body = await bodyJson(req);
        const created = await authStore.createUser(String(body.username ?? ""), body.password, user.id);
        return json(res, 201, { user: created });
      } catch (error) {
        const status = error.message === "username already exists" ? 409
          : error.message.startsWith("Username must") || error.message.startsWith("Password must") ? 400 : 503;
        return json(res, status, { error: status === 503 ? "identity service unavailable" : error.message });
      }
    }
    const userStatusMatch = url.pathname.match(/^\/api\/admin\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/status$/i);
    if (req.method === "PATCH" && userStatusMatch) {
      try {
        const body = await bodyJson(req);
        const updated = await authStore.setUserStatus(userStatusMatch[1], String(body.status ?? ""), user.id);
        if (!updated) return json(res, 404, { error: "user not found" });
        for (const workerSessionId of updated.closedBrowserSessionIds ?? []) {
          screenshotLastCapture.delete(workerSessionId);
          try { await callWorker(`/v1/sessions/${workerSessionId}/close`, "POST"); } catch {}
        }
        const { closedBrowserSessionIds, ...userRecord } = updated;
        return json(res, 200, { user: userRecord });
      } catch (error) {
        const status = error.message.startsWith("Invalid user status") || error.message.includes("last active administrator") || error.message.includes("disable their own account") ? 400 : 503;
        return json(res, status, { error: status === 503 ? "identity service unavailable" : error.message });
      }
    }
    if (req.method === "GET" && url.pathname === "/api/admin/oauth-clients") {
      try {
        return json(res, 200, { clients: await oauthClientStore.list() });
      } catch { return json(res, 503, { error: "OAuth client registry unavailable" }); }
    }
    if (req.method === "POST" && url.pathname === "/api/admin/oauth-clients") {
      try {
        const body = await bodyJson(req);
        const created = await oauthClientStore.create(body, user.id);
        return json(res, 201, created);
      } catch (error) {
        const validation = /^(Client name|Client type|Provide |Redirect URI|At least one scope|Unsupported OAuth scope|Resource audience)/.test(error.message);
        return json(res, validation ? 400 : 503, { error: validation ? error.message : "OAuth client registry unavailable" });
      }
    }
    const oauthClientStatusMatch = url.pathname.match(/^\/api\/admin\/oauth-clients\/(lixh_[A-Za-z0-9_-]+)\/status$/);
    if (req.method === "PATCH" && oauthClientStatusMatch) {
      try {
        const updated = await oauthClientStore.setStatus(oauthClientStatusMatch[1], String((await bodyJson(req)).status ?? ""), user.id);
        return updated ? json(res, 200, { client: updated }) : json(res, 404, { error: "OAuth client not found" });
      } catch (error) {
        return json(res, error.message === "Invalid OAuth client status" ? 400 : 503,
          { error: error.message === "Invalid OAuth client status" ? error.message : "OAuth client registry unavailable" });
      }
    }
    return json(res, 404, { error: "not found" });
  }

  if (req.method === "POST" && url.pathname === "/api/lixh-browser/sessions") {
    let client;
    let createdWorkerSessionId;
    try {
      const body = await bodyJson(req);
      if (body.profile !== "android" && body.profile !== "iphone") return json(res, 400, { error: "invalid profile" });
      client = await database.pool.connect();
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["lixh-browser-runtime-inventory"]);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [user.id]);
      const activeCount = await client.query(
        "SELECT count(*)::int AS count FROM browser_session_ownership WHERE user_id = $1 AND lifecycle_state = 'active'",
        [user.id]
      );
      if (activeCount.rows[0].count >= sessionPolicy.maxActiveSessionsPerUser) {
        await client.query("ROLLBACK");
        return json(res, 429, { error: "user active browser session limit reached", limit: sessionPolicy.maxActiveSessionsPerUser });
      }
      const result = await callWorker("/v1/sessions", "POST", {
        profile: body.profile,
        ownerId: user.id,
        persistLoginState: body.persistLoginState === true
      });
      if (result.status >= 200 && result.status < 300 && result.data.session?.sessionId) {
        const id = result.data.session.sessionId;
        createdWorkerSessionId = id;
        const workerInstanceId = result.data.workerInstanceId;
        if (typeof workerInstanceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(workerInstanceId)) {
          throw new Error("worker returned an invalid process incarnation");
        }
        const persisted = await client.query(
          `INSERT INTO browser_session_ownership
             (worker_session_id, user_id, profile, created_at, lifecycle_state, worker_instance_id, last_activity_at)
           VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()), 'active', $5, now())
           ON CONFLICT (worker_session_id) DO NOTHING
           RETURNING worker_session_id`,
          [id, user.id, body.profile, result.data.session.createdAt ?? null, workerInstanceId]
        );
        if (!persisted.rowCount) throw new Error("worker returned a session identifier that is already owned");
      }
      await client.query("COMMIT");
      return json(res, result.status, result.data);
    } catch (error) {
      if (client) await client.query("ROLLBACK").catch(() => undefined);
      if (createdWorkerSessionId) await callWorker(`/v1/sessions/${createdWorkerSessionId}/close`, "POST").catch(() => undefined);
      return json(res, 502, { error: error.message });
    } finally {
      client?.release();
    }
  }

  if (req.method === "GET" && url.pathname === "/api/lixh-browser/archives") {
    const requestedPage = Number(url.searchParams.get("page") ?? 1);
    const requestedPageSize = Number(url.searchParams.get("pageSize") ?? 20);
    const page = Number.isInteger(requestedPage) ? Math.max(1, requestedPage) : 1;
    const pageSize = Number.isInteger(requestedPageSize) ? Math.min(Math.max(requestedPageSize, 1), 50) : 20;
    try {
      const rows = await database.pool.query(
        `SELECT worker_session_id AS "sessionId", profile, closed_at AS "closedAt"
         FROM browser_session_ownership
         WHERE user_id = $1 AND lifecycle_state = 'closed' AND closed_at IS NOT NULL
         ORDER BY closed_at DESC, worker_session_id DESC
         LIMIT $2 OFFSET $3`,
        [user.id, pageSize + 1, (page - 1) * pageSize]
      );
      const hasMore = rows.rows.length > pageSize;
      const candidates = rows.rows.slice(0, pageSize);
      const retentionHours = Number(process.env.LIXH_BROWSER_ARTIFACT_RETENTION_HOURS ?? 24);
      const retentionMs = (Number.isFinite(retentionHours) && retentionHours > 0 ? retentionHours : 24) * 60 * 60 * 1000;
      const archives = [];
      for (const row of candidates) {
        const result = await callWorker(`/v1/sessions/${row.sessionId}/artifacts`, "GET");
        const manifest = result.status === 200 ? result.data?.manifest : null;
        if (!manifest || manifest.sessionId !== row.sessionId || typeof manifest.closedAt !== "string") continue;
        const closedAt = new Date(manifest.closedAt);
        if (!Number.isFinite(closedAt.getTime())) continue;
        const expiresAt = new Date(closedAt.getTime() + retentionMs);
        if (expiresAt.getTime() <= Date.now()) continue;
        archives.push({
          sessionId: row.sessionId,
          profile: row.profile,
          closedAt: closedAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
          eventCount: Array.isArray(manifest.events) ? manifest.events.length : 0,
          diagnosticCount: Array.isArray(manifest.diagnostics) ? manifest.diagnostics.length : 0,
          screenshotCount: Array.isArray(manifest.screenshots) ? manifest.screenshots.length : 0,
          traceAvailable: manifest.traceAvailable === true
        });
      }
      return json(res, 200, { archives, page, pageSize, hasMore });
    } catch (error) { return json(res, 502, { error: error.message }); }
  }

  const archiveDeleteMatch = url.pathname.match(/^\/api\/lixh-browser\/archives\/([0-9a-f-]{36})$/i);
  if (req.method === "DELETE" && archiveDeleteMatch) {
    const sessionId = archiveDeleteMatch[1];
    try {
      const ownership = await database.pool.query(
        "SELECT 1 FROM browser_session_ownership WHERE worker_session_id = $1 AND user_id = $2 AND lifecycle_state = 'closed'",
        [sessionId, user.id]
      );
      if (!ownership.rowCount) return json(res, 404, { error: "archive not found" });
      const result = await callWorker(`/v1/sessions/${sessionId}/artifacts`, "DELETE");
      if (result.status < 200 || result.status >= 300) {
        return json(res, result.status >= 400 ? result.status : 502, result.data);
      }
      return json(res, 200, { deleted: true, sessionId });
    } catch (error) { return json(res, 502, { error: error.message }); }
  }

  if (req.method === "GET" && url.pathname === "/api/lixh-browser/sessions") {
    let client;
    try {
      client = await database.pool.connect();
      await client.query("BEGIN");
      // Serialize the Runtime snapshot with session creation. Otherwise a
      // session created after the snapshot but before reconciliation could be
      // incorrectly marked lost because it was absent from the older snapshot.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["lixh-browser-runtime-inventory"]);
      const inventory = await callWorker("/v1/sessions", "GET");
      if (inventory.status !== 200 || !Array.isArray(inventory.data.sessions)) {
        await client.query("ROLLBACK");
        return json(res, inventory.status >= 400 ? inventory.status : 502, inventory.data);
      }
      const workerInstanceId = inventory.data.workerInstanceId;
      if (typeof workerInstanceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(workerInstanceId)) {
        await client.query("ROLLBACK");
        return json(res, 502, { error: "worker returned an invalid process incarnation" });
      }
      const activeIds = new Set(inventory.data.sessions.map(session => session?.sessionId)
        .filter(id => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)));
      const stale = await client.query(
        `UPDATE browser_session_ownership
         SET lifecycle_state = 'lost', lost_at = COALESCE(lost_at, now())
         WHERE lifecycle_state = 'active'
           AND (worker_instance_id IS DISTINCT FROM $1::uuid OR NOT (worker_session_id = ANY($2::uuid[])))
         RETURNING worker_session_id`,
        [workerInstanceId, [...activeIds]]
      );
      for (const row of stale.rows) screenshotLastCapture.delete(row.worker_session_id);
      const owned = await client.query(
        `SELECT worker_session_id AS "sessionId", profile, created_at AS "createdAt",
                lifecycle_state AS status, lost_at AS "lostAt"
         FROM browser_session_ownership
         WHERE user_id = $1 AND lifecycle_state IN ('active', 'lost', 'expired')
         ORDER BY created_at DESC`,
        [user.id]
      );
      await client.query("COMMIT");
      return json(res, 200, { sessions: owned.rows });
    } catch (error) {
      if (client) await client.query("ROLLBACK").catch(() => undefined);
      return json(res, 502, { error: error.message });
    } finally {
      client?.release();
    }
  }

  const screenshotMatch = url.pathname.match(/^\/api\/lixh-browser\/sessions\/([0-9a-f-]{36})\/screenshot$/i);
  if (req.method === "GET" && screenshotMatch) {
    const id = screenshotMatch[1];
    const ownership = await database.pool.query("SELECT 1 FROM browser_session_ownership WHERE worker_session_id = $1 AND user_id = $2 AND lifecycle_state = 'active'", [id, user.id]);
    if (!ownership.rowCount) return json(res, 404, { error: "session not found" });
    const lastCapture = screenshotLastCapture.get(id) ?? 0;
    if (Date.now() - lastCapture < 700) return json(res, 429, { error: "screenshot rate limit exceeded" });
    screenshotLastCapture.set(id, Date.now());
    try {
      const result = await callWorkerImage(`/v1/sessions/${id}/screenshot`);
      if (result.status === 404 && result.data?.error === "session not found") {
        await database.pool.query("UPDATE browser_session_ownership SET lifecycle_state = 'lost', lost_at = COALESCE(lost_at, now()) WHERE worker_session_id = $1 AND lifecycle_state = 'active'", [id]);
        screenshotLastCapture.delete(id);
      }
      if (Buffer.isBuffer(result.data)) {
        await database.pool.query(
          "UPDATE browser_session_ownership SET last_activity_at = now() WHERE worker_session_id = $1 AND lifecycle_state = 'active'",
          [id]
        );
        res.writeHead(200, { "content-type": result.contentType, "cache-control": "no-store, no-cache, must-revalidate", "x-content-type-options": "nosniff", "content-length": result.data.length });
        return res.end(result.data);
      }
      return json(res, result.status, result.data);
    } catch (error) { return json(res, 502, { error: error.message }); }
  }

  const tabsMatch = url.pathname.match(/^\/api\/lixh-browser\/sessions\/([0-9a-f-]{36})\/tabs$/i);
  const tabMatch = url.pathname.match(/^\/api\/lixh-browser\/sessions\/([0-9a-f-]{36})\/tabs\/([0-9a-f-]{36})\/(activate|close)$/i);
  if (tabsMatch || tabMatch) {
    const id = (tabsMatch ?? tabMatch)[1];
    const ownership = await database.pool.query("SELECT 1 FROM browser_session_ownership WHERE worker_session_id = $1 AND user_id = $2 AND lifecycle_state = 'active'", [id, user.id]);
    if (!ownership.rowCount) return json(res, 404, { error: "session not found" });
    try {
      if (tabsMatch && req.method === "GET") { const result = await callSessionWorker(id, `/v1/sessions/${id}/tabs`, "GET"); return json(res, result.status, result.data); }
      if (tabsMatch && req.method === "POST") { const result = await callSessionWorker(id, `/v1/sessions/${id}/tabs`, "POST"); return json(res, result.status, result.data); }
      if (tabMatch && req.method === "POST") { const result = await callSessionWorker(id, `/v1/sessions/${id}/tabs/${tabMatch[2]}/${tabMatch[3]}`, "POST"); return json(res, result.status, result.data); }
    } catch (error) { return json(res, 502, { error: error.message }); }
  }
  const session = sessionIdFrom(url.pathname);
  if (session) {
    const ownership = await database.pool.query(
      "SELECT lifecycle_state AS status FROM browser_session_ownership WHERE worker_session_id = $1 AND user_id = $2 AND lifecycle_state IN ('active', 'lost', 'expired', 'closed')",
      [session.id, user.id]
    );
    if (!ownership.rowCount) return json(res, 404, { error: "session not found" });
    const lifecycleState = ownership.rows[0].status;
    if (["close", "complete"].includes(session.suffix) && req.method === "POST") {
      let client;
      try {
        client = await database.pool.connect();
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["lixh-browser-runtime-inventory"]);
        const current = await client.query(
          "SELECT lifecycle_state AS status FROM browser_session_ownership WHERE worker_session_id = $1 AND user_id = $2 FOR UPDATE",
          [session.id, user.id]
        );
        if (!current.rowCount) {
          await client.query("COMMIT");
          return json(res, 404, { error: "session not found" });
        }
        const status = current.rows[0].status;
        if (status === "closed") {
          await client.query("COMMIT");
          return json(res, 200, { closed: true });
        }
        if (status === "lost" || status === "expired") {
          await client.query(
            "UPDATE browser_session_ownership SET lifecycle_state = 'closed', closed_at = now() WHERE worker_session_id = $1 AND user_id = $2 AND lifecycle_state = $3",
            [session.id, user.id, status]
          );
          await client.query("COMMIT");
          screenshotLastCapture.delete(session.id);
          return json(res, 200, { closed: true });
        }
        if (status !== "active") {
          await client.query("COMMIT");
          return json(res, 404, { error: "session not found" });
        }
        const workerAction = session.suffix === "complete" ? "complete" : "close";
        const result = await callWorker(`/v1/sessions/${session.id}/${workerAction}`, "POST");
        if (result.status >= 200 && result.status < 300) {
          await client.query(
            "UPDATE browser_session_ownership SET lifecycle_state = 'closed', closed_at = now() WHERE worker_session_id = $1 AND user_id = $2 AND lifecycle_state = 'active'",
            [session.id, user.id]
          );
          screenshotLastCapture.delete(session.id);
        }
        await client.query("COMMIT");
        if (workerAction === "complete" && result.status >= 200 && result.status < 300
            && typeof result.data?.promotionUrl === "string") {
          let promotionDispatch = { status: "not_available" };
          try {
            promotionDispatch = await dispatchPromotion(user.id, session.id, result.data.promotionUrl);
          } catch {
            promotionDispatch = { status: "dispatch_unavailable" };
          }
          return json(res, result.status, { ...result.data, promotionDispatch });
        }
        return json(res, result.status, result.data);
      } catch (error) {
        if (client) await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client?.release();
      }
    }
    const artifactRequest = session.suffix.startsWith("artifacts");
    if (!artifactRequest && session.suffix !== "close" && lifecycleState !== "active") {
      return json(res, 404, { error: "session not found" });
    }
    if (artifactRequest && lifecycleState !== "closed") {
      return json(res, lifecycleState === "active" ? 409 : 404, {
        error: lifecycleState === "active" ? "close the session before viewing its trace" : "trace artifacts not found"
      });
    }
    if (session.suffix === "close" && lifecycleState !== "active") {
      await database.pool.query(
        "UPDATE browser_session_ownership SET lifecycle_state = 'closed', closed_at = now() WHERE worker_session_id = $1 AND user_id = $2 AND lifecycle_state IN ('lost', 'expired')",
        [session.id, user.id]
      );
      screenshotLastCapture.delete(session.id);
      return json(res, 200, { closed: true });
    }
    try {
      if (!session.suffix && req.method === "POST") {
        const body = await bodyJson(req);
        const result = await callSessionWorker(session.id, `/v1/sessions/${session.id}`, "POST", body);
        return json(res, result.status, result.data);
      }
      if ((session.suffix === "back" || session.suffix === "forward") && req.method === "POST") {
        const result = await callSessionWorker(session.id, "/v1/sessions/" + session.id + "/" + session.suffix, "POST");
        return json(res, result.status, result.data);
      }
      if (session.suffix.startsWith("artifacts") && req.method === "GET") {
        const artifactPath = session.suffix === "artifacts"
          ? `/v1/sessions/${session.id}/artifacts`
          : `/v1/sessions/${session.id}/artifacts/${session.suffix.slice("artifacts/".length)}`;
        const result = await callWorkerImage(artifactPath, 60_000);
        if (!Buffer.isBuffer(result.data)) return json(res, result.status, result.data);
        const name = session.suffix.slice("artifacts/".length);
        res.writeHead(200, {
          "content-type": result.contentType,
          "content-length": result.data.length,
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
          ...(name.endsWith(".zip") ? { "content-disposition": 'attachment; filename="lixh-trace.zip"' } : {})
        });
        return res.end(result.data);
      }
      if (session.suffix === "events" && req.method === "GET") {
        const result = await callSessionWorker(session.id, `/v1/sessions/${session.id}/events`, "GET");
        return json(res, result.status, result.data);
      }
      if (session.suffix === "diagnostics" && req.method === "GET") {
        const requested = Number(url.searchParams.get("limit") ?? 100);
        const limit = Number.isInteger(requested) ? Math.min(Math.max(requested, 1), 300) : 100;
        const types = url.searchParams.getAll("type")
          .filter(type => ["console", "pageerror", "request", "response", "requestfailed"].includes(type));
        const query = new URLSearchParams({ limit: String(limit) });
        for (const type of types) query.append("type", type);
        const result = await callWorker(`/v1/sessions/${session.id}/diagnostics?${query}`, "GET");
        if (result.status === 404 && result.data?.error === "session not found") {
          await database.pool.query(
            "UPDATE browser_session_ownership SET lifecycle_state = 'lost', lost_at = COALESCE(lost_at, now()) WHERE worker_session_id = $1 AND lifecycle_state = 'active'",
            [session.id]
          );
        }
        return json(res, result.status, result.data);
      }
      if (session.suffix === "snapshot" && req.method === "GET") {
        const requested = Number(url.searchParams.get("max_chars") ?? 16_000);
        const maxChars = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1_000), 20_000) : 16_000;
        const result = await callSessionWorker(session.id, `/v1/sessions/${session.id}/snapshot?max_chars=${maxChars}`, "GET");
        if (result.status >= 200 && result.status < 300) {
          await database.pool.query(
            "UPDATE browser_session_ownership SET last_activity_at = now() WHERE worker_session_id = $1 AND lifecycle_state = 'active'",
            [session.id]
          );
        }
        return json(res, result.status, result.data);
      }
      if (session.suffix === "actions" && req.method === "POST") {
        const body = await bodyJson(req);
        const result = await callSessionWorker(session.id, `/v1/sessions/${session.id}/actions`, "POST", body);
        return json(res, result.status, result.data);
      }
    } catch (error) { return json(res, 502, { error: error.message }); }
  }
  return json(res, 404, { error: "not found" });
});

await database.migrate();
await authStore.bootstrapAdministrator(bootstrapUsername, bootstrapPassword);
server.on("upgrade", (req, socket, head) => {
  let url;
  try { url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`); }
  catch { socket.destroy(); return; }
  if (url.pathname !== "/api/browser-extension/connect") { socket.destroy(); return; }
  const protocols = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map(value => value.trim());
  const ticketProtocol = protocols.find(value => value.startsWith("lixh-ticket."));
  const ticket = ticketProtocol?.slice("lixh-ticket.".length);
  const enrollment = ticket ? extensionConnectionTickets.get(ticket) : null;
  if (!enrollment || enrollment.expiresAt <= Date.now()) {
    if (ticket) extensionConnectionTickets.delete(ticket);
    socket.write("HTTP/1.1 401 Unauthorized\\r\\nConnection: close\\r\\n\\r\\n");
    socket.destroy();
    return;
  }
  extensionConnectionTickets.delete(ticket);
  extensionWebSocketServer.handleUpgrade(req, socket, head, ws => {
    const previousSocket = extensionSockets.get(enrollment.deviceId);
    if (previousSocket && previousSocket !== ws) previousSocket.close(1000, "connection replaced");
    extensionSockets.set(enrollment.deviceId, ws);
    ws.send(JSON.stringify({ type: "connected", deviceId: enrollment.deviceId, serverTime: new Date().toISOString() }));
    ws.on("message", raw => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { ws.close(1008, "invalid message"); return; }
      if (message?.type === "ping") {
        void browserExtensionStore.touchDevice(enrollment.deviceId).catch(() => undefined);
        ws.send(JSON.stringify({ type: "pong", serverTime: new Date().toISOString() }));
      } else if (message?.type === "ack") {
        if (typeof message.taskId !== "string" || !/^[0-9a-f-]{36}$/i.test(message.taskId)
            || !["opened", "failed", "rejected"].includes(message.status)) {
          ws.close(1008, "invalid acknowledgement");
          return;
        }
        void promotionTaskStore.acknowledge({
          taskId: message.taskId, deviceId: enrollment.deviceId,
          status: message.status, tabId: message.tabId
        }).catch(() => undefined);
      } else {
        ws.close(1008, "unsupported message");
      }
    });
    ws.on("close", () => { if (extensionSockets.get(enrollment.deviceId) === ws) extensionSockets.delete(enrollment.deviceId); });
    ws.on("error", () => { if (extensionSockets.get(enrollment.deviceId) === ws) extensionSockets.delete(enrollment.deviceId); });
    extensionWebSocketServer.emit("connection", ws, req);
  });
});
const extensionTicketCleanup = setInterval(() => {
  const now = Date.now();
  for (const [ticket, value] of extensionConnectionTickets) if (value.expiresAt <= now) extensionConnectionTickets.delete(ticket);
  void promotionTaskStore.expireQueued().catch(() => undefined);
}, 10_000);
extensionTicketCleanup.unref();

server.listen(port, host, () => process.stdout.write(`Lixh Browser gateway listening on http://${host}:${port}\\n`));

async function shutdown() {
  clearInterval(cleanupInterval);
  clearInterval(extensionTicketCleanup);
  for (const ws of extensionSockets.values()) ws.close(1001, "gateway shutdown");
  extensionSockets.clear();
  extensionWebSocketServer.close();
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeIdleConnections();
  });
  await cimdProxyAgent?.close();
  await database.close();
}

process.once("SIGTERM", () => {
  void shutdown().catch(error => {
    process.stderr.write(`Gateway shutdown failed: ${error instanceof Error ? error.message : "unknown error"}\\n`);
    process.exitCode = 1;
  });
});
process.once("SIGINT", () => {
  void shutdown().catch(error => {
    process.stderr.write(`Gateway shutdown failed: ${error instanceof Error ? error.message : "unknown error"}\\n`);
    process.exitCode = 1;
  });
});
