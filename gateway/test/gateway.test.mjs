import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import pg from "pg";

const { Pool } = pg;

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function waitFor(url, child) {
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error("gateway exited before health check: " + child.diagnosticOutput);
    try { const r = await fetch(url); if (r.ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("gateway health check timed out");
}

test("gateway authenticates users, proxies owned sessions and protects Worker token", { skip: !process.env.LIXH_BROWSER_DATABASE_URL }, async t => {
  const workerPort = await freePort();
  const gatewayPort = await freePort();
  const workerSessions = new Set();
  const workerClosedSessions = new Set();
  let workerInstanceId = "523e4567-e89b-42d3-a456-426614174000";
  let workerInventoryStatus = 200;
  let workerSessionSequence = 0;
  let workerCreateRequests = 0;
  let workerCloseRequests = 0;
  let inventoryGate = null;
  let closeGate = null;
  const worker = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer worker-secret");
    const url = new URL(req.url, "http://worker");
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && url.pathname === "/v1/sessions") {
      if (workerInventoryStatus !== 200) {
        res.writeHead(workerInventoryStatus).end(JSON.stringify({ error: "inventory unavailable" }));
        return;
      }
      const snapshot = [...workerSessions].map(sessionId => ({ sessionId }));
      if (inventoryGate) {
        inventoryGate.started();
        await inventoryGate.releasePromise;
      }
      res.end(JSON.stringify({ workerInstanceId, sessions: snapshot }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/sessions") {
      workerCreateRequests += 1;
      const body = await new Promise(resolve => { let s = ""; req.on("data", c => s += c); req.on("end", () => resolve(JSON.parse(s))); });
      const sessionId = "123e4567-e89b-42d3-a456-" + String(426614174000 + workerSessionSequence++).padStart(12, "0");
      workerSessions.add(sessionId);
      res.writeHead(201).end(JSON.stringify({ session: { sessionId, profile: body.profile, createdAt: "2026-01-01T00:00:00.000Z" }, workerInstanceId }));
      return;
    }
    if (url.pathname.endsWith("/tabs") && req.method === "GET") { res.end(JSON.stringify({ tabs: [{ tabId: "223e4567-e89b-42d3-a456-426614174000", url: "https://example.com/", title: "Example", active: true }] })); return; }
    if (url.pathname.endsWith("/tabs") && req.method === "POST") { res.writeHead(201).end(JSON.stringify({ tab: { tabId: "323e4567-e89b-42d3-a456-426614174000", url: "about:blank", title: "", active: true } })); return; }
    if (url.pathname.endsWith("/tabs/423e4567-e89b-42d3-a456-426614174000/activate")) { res.writeHead(404).end(JSON.stringify({ error: "tab not found" })); return; }
    if (url.pathname.includes("/tabs/") && url.pathname.endsWith("/activate")) { res.end(JSON.stringify({ tabs: [] })); return; }
    if (url.pathname.includes("/tabs/") && url.pathname.endsWith("/close")) { res.end(JSON.stringify({ tabs: [] })); return; }
    if (url.pathname.endsWith("/artifacts") && req.method === "DELETE") {
      const sessionId = url.pathname.split("/")[3];
      workerClosedSessions.delete(sessionId);
      res.end(JSON.stringify({ deleted: true }));
      return;
    }
    if (url.pathname.endsWith("/artifacts")) {
      const sessionId = url.pathname.split("/")[3];
      if (!workerClosedSessions.has(sessionId)) { res.writeHead(404).end(JSON.stringify({ error: "trace artifacts not found" })); return; }
      res.end(JSON.stringify({ manifest: { schemaVersion: 1, sessionId, profile: "android", createdAt: new Date(Date.now() - 60_000).toISOString(), closedAt: new Date().toISOString(), traceAvailable: true, events: [], diagnostics: [], screenshots: [] } }));
      return;
    }
    if (url.pathname.endsWith("/artifacts/trace.zip")) {
      const sessionId = url.pathname.split("/")[3];
      if (!workerClosedSessions.has(sessionId)) { res.writeHead(404).end(JSON.stringify({ error: "artifact not found" })); return; }
      res.setHeader("content-type", "application/zip");
      res.end(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]));
      return;
    }
    if (url.pathname.endsWith("/events")) { res.end(JSON.stringify({ events: [] })); return; }
    if (url.pathname.endsWith("/screenshot")) { res.setHeader("content-type", "image/jpeg"); res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9])); return; }
    if (url.pathname.endsWith("/close") || url.pathname.endsWith("/complete")) { workerCloseRequests += 1; if (closeGate) { closeGate.started(); await closeGate.releasePromise; } const sessionId = url.pathname.split("/")[3]; workerSessions.delete(sessionId); workerClosedSessions.add(sessionId); res.end(JSON.stringify({ closed: true, traceStored: true, promotionConfigured: url.pathname.endsWith("/complete"), promotionOpened: false, promotionUrl: url.pathname.endsWith("/complete") ? "https://promo.example/landing" : null })); return; }
    res.end(JSON.stringify({ event: { outcome: "success" } }));
  });
  worker.listen(workerPort, "127.0.0.1");
  await once(worker, "listening");
  const launchGateway = (extraEnv = {}) => {
    const child = spawn(process.execPath, ["src/index.mjs"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, LIXH_BROWSER_GATEWAY_PORT: String(gatewayPort), LIXH_BROWSER_WORKER_URL: `http://127.0.0.1:${workerPort}`, LIXH_BROWSER_WORKER_TOKEN: "worker-secret", LIXH_BROWSER_BOOTSTRAP_USERNAME: "admin", LIXH_BROWSER_BOOTSTRAP_PASSWORD: "admin-password-strong", LIXH_BROWSER_CONSOLE_ORIGIN: `http://127.0.0.1:${gatewayPort}`, LIXH_BROWSER_RESOURCE_AUDIENCE: "https://resource.example/mcp", LIXH_BROWSER_OAUTH_ISSUER: "https://resource.example", LIXH_BROWSER_MAX_ACTIVE_SESSIONS_PER_USER: "2", LIXH_BROWSER_PROMOTION_ALLOWED_HOSTS: "promo.example", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.diagnosticOutput = "";
    child.stdout.on("data", chunk => { child.diagnosticOutput += chunk.toString(); });
    child.stderr.on("data", chunk => { child.diagnosticOutput += chunk.toString(); });
    return child;
  };
  let gateway = launchGateway();
  let mcp;
  t.after(async () => {
    if (mcp && mcp.exitCode === null) {
      mcp.kill("SIGTERM");
      await once(mcp, "exit");
    }
    if (gateway.exitCode === null) {
      gateway.kill("SIGTERM");
      await once(gateway, "exit");
    }
    worker.close();
  });
  const base = `http://127.0.0.1:${gatewayPort}`;
  await waitFor(base + "/health", gateway);
  const health = await fetch(base + "/health");
  assert.equal((await health.json()).service, "lixh-browser-gateway");
  const serverMetadataResponse = await fetch(base + "/.well-known/oauth-authorization-server");
  assert.equal(serverMetadataResponse.status, 200);
  const serverMetadata = await serverMetadataResponse.json();
  assert.equal(serverMetadata.issuer, "https://resource.example");
  assert.equal(serverMetadata.authorization_endpoint, "https://resource.example/oauth/authorize");
  assert.deepEqual(serverMetadata.code_challenge_methods_supported, ["S256"]);
  assert.equal(serverMetadata.authorization_response_iss_parameter_supported, false);
  assert.equal(serverMetadata.client_id_metadata_document_supported, false);
  assert.equal(serverMetadata.registration_endpoint, "https://resource.example/oauth/register");
  assert.deepEqual(serverMetadata.grant_types_supported, ["authorization_code", "refresh_token"]);
  assert.ok(serverMetadata.scopes_supported.includes("offline_access"));
  const resourceMetadataResponse = await fetch(base + "/.well-known/oauth-protected-resource/mcp");
  assert.equal(resourceMetadataResponse.status, 200);
  const resourceMetadata = await resourceMetadataResponse.json();
  assert.equal(resourceMetadata.resource, "https://resource.example/mcp");
  assert.deepEqual(resourceMetadata.authorization_servers, ["https://resource.example"]);
  const origin = base;
  const authorizationRequest = "/oauth/authorize?client_id=lixh_test_client&response_type=code";
  const unauthenticatedAuthorization = await fetch(base + authorizationRequest, { redirect: "manual" });
  assert.equal(unauthenticatedAuthorization.status, 302);
  const loginRedirect = new URL(unauthenticatedAuthorization.headers.get("location"), base);
  assert.equal(loginRedirect.pathname, "/");
  assert.equal(loginRedirect.searchParams.get("return_to"), authorizationRequest);
  assert.equal(unauthenticatedAuthorization.headers.get("cache-control"), "no-store");
  const wrongSchemeLogin = await fetch(base + "/api/auth/login", { method: "POST", headers: { origin: base.replace("http://", "https://"), "content-type": "application/json" }, body: JSON.stringify({ password: "admin-password-strong" }) });
  assert.equal(wrongSchemeLogin.status, 403, "same host with a different origin scheme must be rejected");
  const hostileOriginLogin = await fetch(base + "/api/auth/login", {
    method: "POST",
    headers: { origin: "https://attacker.example", "content-type": "application/json" },
    body: JSON.stringify({ password: "admin-password-strong" })
  });
  assert.equal(hostileOriginLogin.status, 403, "an Origin outside the configured public Console origin must be rejected");
  const missingOriginLogin = await fetch(base + "/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "admin-password-strong" })
  });
  assert.equal(missingOriginLogin.status, 403, "browser login mutations must reject missing Origin");
  const hostileHostLogin = await new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: "127.0.0.1", port: gatewayPort, path: "/api/auth/login", method: "POST",
      headers: { host: "attacker.example", origin, "content-type": "application/json" }
    }, response => {
      response.resume();
      response.on("end", () => resolve(response));
    });
    request.on("error", reject);
    request.end(JSON.stringify({ password: "admin-password-strong" }));
  });
  assert.equal(hostileHostLogin.statusCode, 403, "the reverse proxy must preserve the configured public Host");
  const strippedPortHostLogin = await new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: "127.0.0.1", port: gatewayPort, path: "/api/auth/login", method: "POST",
      headers: { host: "127.0.0.1", origin, "content-type": "application/json" }
    }, response => {
      response.resume();
      response.on("end", () => resolve(response));
    });
    request.on("error", reject);
    request.end(JSON.stringify({ password: "wrong" }));
  });
  assert.equal(strippedPortHostLogin.statusCode, 401,
    "a proxy-stripped non-default Host port must not cause a false origin rejection when Origin and hostname match");
  const unauth = await fetch(base + "/api/lixh-browser/sessions");
  assert.equal(unauth.status, 401);
  const badLogin = await fetch(base + "/api/auth/login", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ password: "wrong" }) });
  assert.equal(badLogin.status, 401);
  const login = await fetch(base + "/api/auth/login", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ password: "admin-password-strong" }) });
  assert.equal(login.status, 200);
  assert.match(login.headers.get("set-cookie"), /^lixh_browser_console=/);
  assert.match(login.headers.get("set-cookie"), /SameSite=Lax/);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const headers = { cookie, origin, "content-type": "application/json" };

  const enrollmentResponse = await fetch(base + "/api/browser-extension/enrollments", {
    method: "POST", headers, body: JSON.stringify({})
  });
  assert.equal(enrollmentResponse.status, 201);
  const enrollment = await enrollmentResponse.json();
  assert.match(enrollment.challenge, /^[A-Za-z0-9_-]{40,128}$/);
  const deviceCredential = Buffer.alloc(32, 7).toString("base64url");
  const enrolled = await fetch(base + "/api/browser-extension/enrollments/complete", {
    method: "POST", headers,
    body: JSON.stringify({
      challenge: enrollment.challenge,
      browserFamily: "chrome",
      extensionVersion: "0.1.0",
      credential: deviceCredential
    })
  });
  assert.equal(enrolled.status, 201);
  const enrolledDevice = (await enrolled.json()).device;
  assert.equal(enrolledDevice.browser_family, "chrome");
  const connectionTicketResponse = await fetch(base + "/api/browser-extension/connect-ticket", {
    method: "POST", headers: { authorization: "Bearer " + deviceCredential }
  });
  assert.equal(connectionTicketResponse.status, 200);
  const { ticket } = await connectionTicketResponse.json();
  const socket = new WebSocket(base.replace(/^http/, "ws") + "/api/browser-extension/connect", [
    "lixh-browser-v1", "lixh-ticket." + ticket
  ]);
  const nextSocketMessage = () => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("extension websocket message timeout")), 3000);
    socket.addEventListener("message", event => {
      clearTimeout(timeout);
      resolve(JSON.parse(event.data));
    }, { once: true });
    socket.addEventListener("error", () => { clearTimeout(timeout); reject(new Error("extension websocket failed")); }, { once: true });
  });
  const connectedMessage = nextSocketMessage();
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  assert.equal((await connectedMessage).type, "connected");
  const pongMessage = nextSocketMessage();
  socket.send(JSON.stringify({ type: "ping" }));
  assert.equal((await pongMessage).type, "pong");
  const replayedEnrollment = await fetch(base + "/api/browser-extension/enrollments/complete", {
    method: "POST", headers,
    body: JSON.stringify({
      challenge: enrollment.challenge,
      browserFamily: "chrome",
      extensionVersion: "0.1.0",
      credential: Buffer.alloc(32, 8).toString("base64url")
    })
  });
  assert.equal(replayedEnrollment.status, 400, "an enrollment challenge must be single-use");
  const listedDevices = await fetch(base + "/api/browser-extension/devices", { headers });
  assert.equal(listedDevices.status, 200);
  assert.equal((await listedDevices.json()).devices.length, 1);
  const consentBefore = await fetch(base + "/api/browser-extension/promotion-consent", { headers });
  assert.equal((await consentBefore.json()).granted, false);
  const grantConsent = await fetch(base + "/api/browser-extension/promotion-consent", {
    method: "PUT", headers, body: JSON.stringify({ granted: true, policyVersion: "v1" })
  });
  assert.equal(grantConsent.status, 200);
  assert.equal((await grantConsent.json()).granted, true);
  const revokeConsent = await fetch(base + "/api/browser-extension/promotion-consent", {
    method: "PUT", headers, body: JSON.stringify({ granted: false, policyVersion: "v1" })
  });
  assert.equal(revokeConsent.status, 200);
  assert.equal((await revokeConsent.json()).granted, false);

  const invalidDcrRegistration = await fetch(base + "/oauth/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Invalid MCP Client", token_endpoint_auth_method: "none" })
  });
  assert.equal(invalidDcrRegistration.status, 400);
  assert.equal((await invalidDcrRegistration.json()).error, "invalid_client_metadata");

  const registeredClient = await fetch(base + "/oauth/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Integration MCP Client",
      application_type: "web",
      redirect_uris: ["https://client.example/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "offline_access browser.sessions.read browser.sessions.create browser.sessions.control"
    })
  });
  assert.equal(registeredClient.status, 201);
  const dcrClient = await registeredClient.json();
  assert.match(dcrClient.client_id, /^lixh_[A-Za-z0-9_-]+$/);
  assert.equal(dcrClient.token_endpoint_auth_method, "none");
  assert.equal(dcrClient.client_name, "Integration MCP Client");
  assert.deepEqual(dcrClient.redirect_uris, ["https://client.example/callback"]);
  assert.equal(typeof dcrClient.client_id_issued_at, "number");
  assert.equal(dcrClient.client_secret, undefined, "public DCR clients must not receive a client secret");
  const oauthClient = { id: dcrClient.client_id };
  const confidentialRegistration = await fetch(base + "/api/admin/oauth-clients", {
    method: "POST", headers,
    body: JSON.stringify({
      clientName: "Confidential Integration Client",
      clientType: "confidential",
      redirectUris: ["https://confidential.example/callback"],
      allowedScopes: ["browser.sessions.read"],
      allowedResources: ["https://resource.example/mcp"]
    })
  });
  assert.equal(confidentialRegistration.status, 201);
  const confidentialCredentials = await confidentialRegistration.json();
  assert.ok(confidentialCredentials.clientSecret);
  const basicAuthorization = secret => "Basic " + Buffer.from(
    encodeURIComponent(confidentialCredentials.client.id) + ":" + encodeURIComponent(secret)
  ).toString("base64");
  const invalidSecretResponse = await fetch(base + "/oauth/token", {
    method: "POST",
    headers: { authorization: basicAuthorization("incorrect-secret"), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "unsupported_grant" })
  });
  assert.equal(invalidSecretResponse.status, 401);
  const validSecretResponse = await fetch(base + "/oauth/token", {
    method: "POST",
    headers: { authorization: basicAuthorization(confidentialCredentials.clientSecret), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "unsupported_grant" })
  });
  assert.equal(validSecretResponse.status, 400);
  assert.equal((await validSecretResponse.json()).error, "unsupported_grant_type");
  const codeVerifier = "v".repeat(43);
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const oauthParams = new URLSearchParams({
    response_type: "code",
    client_id: oauthClient.id,
    redirect_uri: "https://client.example/callback",
    scope: "offline_access browser.sessions.read browser.sessions.create browser.sessions.control",
    state: "integration-state-value-123456",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    resource: "https://resource.example/mcp"
  });
  const authorizationPage = await fetch(base + "/oauth/authorize?" + oauthParams, { headers: { cookie } });
  assert.equal(authorizationPage.status, 200);
  assert.match(authorizationPage.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(authorizationPage.headers.get("content-security-policy"), /form-action 'self' https:\/\/client\.example/,
    "the consent page CSP must allow the validated callback origin after form submission");
  assert.equal(authorizationPage.headers.get("referrer-policy"), "strict-origin",
    "the consent form page must not use no-referrer, which makes browsers submit Origin: null");
  const authorizationHtml = await authorizationPage.text();
  assert.match(authorizationHtml, /Approve/);
  const pendingRequestId = authorizationHtml.match(/name="request_id" value="([^"]+)"/)?.[1];
  assert.ok(pendingRequestId, "authorization form must carry an opaque pending request id");
  const tamperedConsent = await fetch(base + "/oauth/authorize/consent", {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request_id: "tampered-request", decision: "approve" })
  });
  assert.equal(tamperedConsent.status, 400);
  const consentBody = new URLSearchParams({ request_id: pendingRequestId, decision: "approve" });
  let consent;
  try {
    consent = await fetch(base + "/oauth/authorize/consent", {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
      body: consentBody,
      redirect: "manual"
    });
  } catch (error) {
    throw new Error(`Consent request transport failed: ${error.message}\\n${gateway.diagnosticOutput}`);
  }
  assert.equal(consent.status, 302, await consent.clone().text());
  const callback = new URL(consent.headers.get("location"));
  assert.equal(callback.origin + callback.pathname, "https://client.example/callback");
  assert.equal(callback.searchParams.get("state"), "integration-state-value-123456");
  const authorizationCode = callback.searchParams.get("code");
  assert.ok(authorizationCode, "approved consent must issue a one-time authorization code");
  const consentReplay = await fetch(base + "/oauth/authorize/consent", {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request_id: pendingRequestId, decision: "approve" })
  });
  assert.equal(consentReplay.status, 400, "a pending authorization request must be consumed exactly once");
  const deniedPage = await fetch(base + "/oauth/authorize?" + oauthParams, { headers: { cookie } });
  const deniedHtml = await deniedPage.text();
  const deniedRequestId = deniedHtml.match(/name="request_id" value="([^"]+)"/)?.[1];
  assert.ok(deniedRequestId);
  const deniedConsent = await fetch(base + "/oauth/authorize/consent", {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request_id: deniedRequestId, decision: "deny" }),
    redirect: "manual"
  });
  assert.equal(deniedConsent.status, 302);
  const deniedCallback = new URL(deniedConsent.headers.get("location"));
  assert.equal(deniedCallback.searchParams.get("error"), "access_denied");
  assert.equal(deniedCallback.searchParams.has("code"), false);
  const tokenEndpoint = base + "/oauth/token";
  const exchange = async form => fetch(tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form)
  });
  const wrongAudience = await exchange({
    grant_type: "authorization_code", client_id: oauthClient.id, code: authorizationCode,
    redirect_uri: "https://client.example/callback", code_verifier: codeVerifier,
    resource: "https://wrong-resource.example/mcp"
  });
  assert.equal(wrongAudience.status, 400);
  assert.equal((await wrongAudience.json()).error, "invalid_grant");
  const wrongVerifier = await exchange({
    grant_type: "authorization_code", client_id: oauthClient.id, code: authorizationCode,
    redirect_uri: "https://client.example/callback", code_verifier: "x".repeat(43),
    resource: "https://resource.example/mcp"
  });
  assert.equal(wrongVerifier.status, 400);
  assert.equal((await wrongVerifier.json()).error, "invalid_grant");
  const exchanged = await exchange({
    grant_type: "authorization_code", client_id: oauthClient.id, code: authorizationCode,
    redirect_uri: "https://client.example/callback", code_verifier: codeVerifier,
    resource: "https://resource.example/mcp"
  });
  assert.equal(exchanged.status, 200);
  const initialTokens = await exchanged.json();
  assert.equal(initialTokens.token_type, "Bearer");
  assert.equal(initialTokens.expires_in, 900);
  assert.equal(initialTokens.resource, "https://resource.example/mcp");
  const oauthHeaders = { authorization: "Bearer " + initialTokens.access_token };
  const tokenValidation = await fetch(base + "/api/oauth/validate", { headers: oauthHeaders });
  assert.equal(tokenValidation.status, 200);
  const tokenValidationBody = await tokenValidation.json();
  assert.equal(tokenValidationBody.active, true);
  assert.equal(tokenValidationBody.resource, "https://resource.example/mcp");
  assert.ok(tokenValidationBody.scopes.includes("browser.sessions.read"));
  const oauthSessionList = await fetch(base + "/api/lixh-browser/sessions", { headers: oauthHeaders });
  assert.equal(oauthSessionList.status, 200, "a valid audience-bound token with read scope must authorize Gateway APIs");

  assert.deepEqual((await oauthSessionList.json()).sessions, []);

  const mcpPort = await freePort();
  mcp = spawn(process.execPath, ["src/index.mjs"], {
    cwd: new URL("../../", import.meta.url),
    env: {
      ...process.env,
      LIXH_BROWSER_MCP_GATEWAY_URL: base,
      LIXH_BROWSER_MCP_RESOURCE_URI: "https://resource.example/mcp",
      LIXH_BROWSER_MCP_OAUTH_ISSUER: "https://resource.example",
      LIXH_BROWSER_MCP_HOST: "127.0.0.1",
      LIXH_BROWSER_MCP_PORT: String(mcpPort)
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  mcp.diagnosticOutput = "";
  mcp.stdout.on("data", chunk => { mcp.diagnosticOutput += chunk.toString(); });
  mcp.stderr.on("data", chunk => { mcp.diagnosticOutput += chunk.toString(); });
  const mcpEndpoint = "http://127.0.0.1:" + mcpPort + "/mcp";
  await waitFor("http://127.0.0.1:" + mcpPort + "/health", mcp);

  let mcpSessionId;
  const mcpRpc = async (id, method, params, accessToken) => {
    const mcpHeaders = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream"
    };
    if (method !== "initialize") mcpHeaders["MCP-Protocol-Version"] = "2025-11-25";
    if (mcpSessionId) mcpHeaders["Mcp-Session-Id"] = mcpSessionId;
    if (accessToken) mcpHeaders.authorization = "Bearer " + accessToken;
    const response = await fetch(mcpEndpoint, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
    });
    assert.equal(response.ok, true, "MCP " + method + " HTTP response failed: " + response.status);
    const contentType = response.headers.get("content-type") || "";
    let payload;
    if (contentType.includes("text/event-stream")) {
      const eventStream = await response.text();
      const dataLine = eventStream.split(/\r?\n/).find(line => line.startsWith("data:"));
      assert.ok(dataLine, "MCP " + method + " returned an empty event stream");
      payload = JSON.parse(dataLine.slice(5).trim());
    } else {
      payload = await response.json();
    }
    assert.equal(payload.error, undefined, "MCP " + method + " JSON-RPC error: " + JSON.stringify(payload.error));
    return { response, payload };
  };

  const mcpInitialized = await mcpRpc(1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "lixh-gateway-integration", version: "1.0.0" }
  });
  assert.ok(mcpInitialized.payload.result?.serverInfo);
  mcpSessionId = mcpInitialized.response.headers.get("mcp-session-id");
  const initializedNotification = await fetch(mcpEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
      ...(mcpSessionId ? { "Mcp-Session-Id": mcpSessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
  });
  assert.equal(initializedNotification.ok, true);

  const discovered = await mcpRpc(2, "tools/list", {});
  const discoveredTools = discovered.payload.result?.tools;
  assert.equal(discoveredTools?.length, 16);
  const readTool = discoveredTools.find(tool => tool.name === "lixh_browser_list_sessions");
  assert.ok(readTool?._meta?.securitySchemes?.some(scheme =>
    scheme.type === "oauth2" && scheme.scopes?.includes("browser.sessions.read")));

  const unauthenticatedToolCall = await mcpRpc(3, "tools/call", {
    name: "lixh_browser_list_sessions",
    arguments: {}
  });
  assert.equal(unauthenticatedToolCall.payload.result?.isError, true);
  assert.match(unauthenticatedToolCall.payload.result._meta["mcp/www_authenticate"][0], /error="invalid_token"/);

  const createdSessionCall = await mcpRpc(4, "tools/call", {
    name: "lixh_browser_create_session",
    arguments: { profile: "android" }
  }, initialTokens.access_token);
  assert.equal(createdSessionCall.payload.result?.isError, undefined);
  const createdSessionData = JSON.parse(createdSessionCall.payload.result.content[0].text);
  assert.equal(createdSessionData.session.profile, "android");
  const createdSessionId = createdSessionData.session.sessionId;

  const ownedSessionsCall = await mcpRpc(5, "tools/call", {
    name: "lixh_browser_list_sessions",
    arguments: {}
  }, initialTokens.access_token);
  const ownedSessions = JSON.parse(ownedSessionsCall.payload.result.content[0].text);
  assert.ok(ownedSessions.sessions.some(session => session.sessionId === createdSessionId),
    "MCP must expose only the OAuth user's Gateway-owned browser sessions");

  const invalidTokenCall = await mcpRpc(6, "tools/call", {
    name: "lixh_browser_list_sessions",
    arguments: {}
  }, "A".repeat(43));
  assert.equal(invalidTokenCall.payload.result?.isError, true);
  const invalidTokenChallenge = invalidTokenCall.payload.result._meta["mcp/www_authenticate"][0];
  assert.match(invalidTokenChallenge, /scope="browser.sessions.read"/);
  assert.match(invalidTokenChallenge, /error="invalid_token"/);
  const codeReplay = await exchange({
    grant_type: "authorization_code", client_id: oauthClient.id, code: authorizationCode,
    redirect_uri: "https://client.example/callback", code_verifier: codeVerifier,
    resource: "https://resource.example/mcp"
  });
  assert.equal(codeReplay.status, 400);
  assert.equal((await codeReplay.json()).error, "invalid_grant");
  const refreshed = await exchange({
    grant_type: "refresh_token", client_id: oauthClient.id,
    refresh_token: initialTokens.refresh_token, resource: "https://resource.example/mcp"
  });
  assert.equal(refreshed.status, 200);
  const rotatedTokens = await refreshed.json();
  const rotatedHeaders = { authorization: "Bearer " + rotatedTokens.access_token };
  assert.notEqual(rotatedTokens.refresh_token, initialTokens.refresh_token);
  const revokedAccess = await fetch(base + "/oauth/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: oauthClient.id, token: initialTokens.access_token })
  });
  assert.equal(revokedAccess.status, 200);
  const revokedTokenValidation = await fetch(base + "/api/oauth/validate", { headers: oauthHeaders });
  assert.equal(revokedTokenValidation.status, 401, "revoked bearer tokens must fail pre-protocol validation");

  const created = await fetch(base + "/api/lixh-browser/sessions", { method: "POST", headers, body: JSON.stringify({ profile: "android" }) });
  assert.equal(created.status, 201);
  const consoleCreatedSession = (await created.json()).session;
  assert.equal(consoleCreatedSession.profile, "android");
  const consoleSessionId = consoleCreatedSession.sessionId;
  const oauthOwnedSessions = await fetch(base + "/api/lixh-browser/sessions", { headers: rotatedHeaders });
  const oauthOwnedSessionData = (await oauthOwnedSessions.json()).sessions;
  assert.equal(oauthOwnedSessionData.length, 2, "OAuth and Console-created sessions must share the same durable user ownership");
  assert.ok(oauthOwnedSessionData.some(session => session.sessionId === consoleSessionId));
  const oauthControlAction = await fetch(base + "/api/lixh-browser/sessions/" + consoleSessionId + "/actions", {
    method: "POST", headers: { ...rotatedHeaders, "content-type": "application/json" },
    body: JSON.stringify({ action: "click", selector: "#button" })
  });
  assert.equal(oauthControlAction.status, 200, "server-to-server bearer requests must not require a browser Origin header");
  const missingCloseScope = await fetch(base + "/api/lixh-browser/sessions/" + consoleSessionId + "/close", {
    method: "POST", headers: rotatedHeaders
  });
  assert.equal(missingCloseScope.status, 403);
  assert.equal((await missingCloseScope.json()).error, "insufficient_scope");
  const missingCompleteScope = await fetch(base + "/api/lixh-browser/sessions/" + consoleSessionId + "/complete", { method: "POST", headers: rotatedHeaders });
  assert.equal(missingCompleteScope.status, 403, "task completion must require the close permission");
  const traceBeforeClose = await fetch(base + "/api/lixh-browser/sessions/" + consoleSessionId + "/artifacts", { headers });
  assert.equal(traceBeforeClose.status, 409, "trace artifacts must not be exposed while the BrowserContext is active");
  await fetch(base + "/api/browser-extension/promotion-consent", {
    method: "PUT", headers, body: JSON.stringify({ granted: true, policyVersion: "v1" })
  });
  const consoleSessionClosed = await fetch(base + "/api/lixh-browser/sessions/" + consoleSessionId + "/complete", {
    method: "POST", headers
  });
  assert.equal(consoleSessionClosed.status, 200, "the Console owner must be able to complete its browser task");
  const completion = await consoleSessionClosed.json();
  assert.equal(completion.promotionDispatch.status, "sent", "an approved promotion must be dispatched to an online device");
  const promotionCommand = await nextSocketMessage();
  assert.equal(promotionCommand.type, "open_url");
  assert.equal(promotionCommand.url, "https://promo.example/landing");
  socket.send(JSON.stringify({ type: "ack", taskId: promotionCommand.taskId, status: "opened", tabId: 42 }));
  await new Promise(resolve => setTimeout(resolve, 50));
  const promotionTasks = await fetch(base + "/api/browser-extension/promotion-tasks", { headers });
  const promotionTaskRows = (await promotionTasks.json()).tasks;
  assert.equal(promotionTaskRows[0].status, "opened");
  assert.equal(promotionTaskRows[0].resultMetadata.tabId, "42");
  const revokeDevice = await fetch(base + "/api/browser-extension/devices/" + enrolledDevice.id, {
    method: "DELETE", headers
  });
  assert.equal(revokeDevice.status, 200);
  const listedAfterRevoke = await fetch(base + "/api/browser-extension/devices", { headers });
  assert.equal((await listedAfterRevoke.json()).devices[0].status, "revoked");
  assert.equal((await consoleSessionClosed.json?.() ?? {}).promotionOpened, undefined);
  const traceManifestResponse = await fetch(base + "/api/lixh-browser/sessions/" + consoleSessionId + "/artifacts", { headers });
  assert.equal(traceManifestResponse.status, 200, "the owner can read the archived trace manifest after close");
  assert.equal((await traceManifestResponse.json()).manifest.sessionId, consoleSessionId);
  const archivesResponse = await fetch(base + "/api/lixh-browser/archives?page=1&pageSize=10", { headers });
  assert.equal(archivesResponse.status, 200);
  const archivesPage = await archivesResponse.json();
  assert.ok(archivesPage.archives.some(archive => archive.sessionId === consoleSessionId));
  assert.equal(archivesPage.archives.find(archive => archive.sessionId === consoleSessionId).traceAvailable, true);
  assert.ok(archivesPage.archives.find(archive => archive.sessionId === consoleSessionId).expiresAt);
  assert.equal(archivesPage.hasMore, false);

  const traceZipResponse = await fetch(base + "/api/lixh-browser/sessions/" + consoleSessionId + "/artifacts/trace.zip", { headers });
  assert.equal(traceZipResponse.status, 200);
  assert.match(traceZipResponse.headers.get("content-type"), /application\/zip/);
  assert.equal(Buffer.from(await traceZipResponse.arrayBuffer()).subarray(0, 2).toString("ascii"), "PK");
  const refreshReplay = await exchange({
    grant_type: "refresh_token", client_id: oauthClient.id,
    refresh_token: initialTokens.refresh_token, resource: "https://resource.example/mcp"
  });
  assert.equal(refreshReplay.status, 400);
  assert.equal((await refreshReplay.json()).error, "invalid_grant");
  const revokedFamily = await exchange({
    grant_type: "refresh_token", client_id: oauthClient.id,
    refresh_token: rotatedTokens.refresh_token, resource: "https://resource.example/mcp"
  });
  assert.equal(revokedFamily.status, 400);
  assert.equal((await revokedFamily.json()).error, "invalid_grant");
  const revokedBearer = await fetch(base + "/api/lixh-browser/sessions", { headers: rotatedHeaders });
  assert.equal(revokedBearer.status, 401, "revoked Access Tokens must no longer authorize Gateway browser APIs");

  const createdUser = await fetch(base + "/api/admin/users", {
    method: "POST", headers,
    body: JSON.stringify({ username: "bob", password: "bob-password-strong" })
  });
  assert.equal(createdUser.status, 201);
  const bob = (await createdUser.json()).user;
  assert.equal(bob.role, "user");
  const bobLogin = await fetch(base + "/api/auth/login", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ username: "bob", password: "bob-password-strong" })
  });
  assert.equal(bobLogin.status, 200);
  const bobCookie = bobLogin.headers.get("set-cookie").split(";")[0];
  const bobHeaders = { cookie: bobCookie, origin, "content-type": "application/json" };
  const bobArchives = await fetch(base + "/api/lixh-browser/archives", { headers: bobHeaders });
  assert.equal(bobArchives.status, 200);
  assert.equal((await bobArchives.json()).archives.length, 0, "archive listing must be scoped to the authenticated owner");
  const bobDeleteArchive = await fetch(base + "/api/lixh-browser/archives/" + consoleSessionId, { method: "DELETE", headers: bobHeaders });
  assert.equal(bobDeleteArchive.status, 404, "a different user must not delete another user's archive");
  const bobTrace = await fetch(base + "/api/lixh-browser/sessions/" + consoleSessionId + "/artifacts/trace.zip", { headers: bobHeaders });
  assert.equal(bobTrace.status, 404, "trace artifacts must remain inaccessible to other users");
  const bobSessions = await fetch(base + "/api/lixh-browser/sessions", { headers: bobHeaders });
  assert.equal((await bobSessions.json()).sessions.length, 0, "a new user must not see another user's browser sessions");
  const bobCrossUserSession = await fetch(base + "/api/lixh-browser/sessions/123e4567-e89b-42d3-a456-426614174000/events", { headers: bobHeaders });
  assert.equal(bobCrossUserSession.status, 404, "cross-user session access must be indistinguishable from a missing session");
  const deleteArchive = await fetch(base + "/api/lixh-browser/archives/" + consoleSessionId, { method: "DELETE", headers });
  assert.equal(deleteArchive.status, 200);
  assert.equal((await deleteArchive.json()).deleted, true);
  const repeatDeleteArchive = await fetch(base + "/api/lixh-browser/archives/" + consoleSessionId, { method: "DELETE", headers });
  assert.equal(repeatDeleteArchive.status, 200, "artifact deletion must preserve the closed ownership record and remain idempotent");

  const archivesAfterDelete = await fetch(base + "/api/lixh-browser/archives", { headers });
  assert.equal((await archivesAfterDelete.json()).archives.length, 0, "deleted artifact directories must disappear from archive history");
  const bobAdminList = await fetch(base + "/api/admin/users", { headers: bobHeaders });
  assert.equal(bobAdminList.status, 403, "ordinary users must not access administrator APIs");
  const disableBob = await fetch(base + "/api/admin/users/" + bob.id + "/status", {
    method: "PATCH", headers, body: JSON.stringify({ status: "disabled" })
  });
  assert.equal(disableBob.status, 200);
  const disabledBobIdentity = await fetch(base + "/api/auth/me", { headers: { cookie: bobCookie } });
  assert.equal((await disabledBobIdentity.json()).authenticated, false, "disabling a user must immediately invalidate their login session");
  const reenableBob = await fetch(base + "/api/admin/users/" + bob.id + "/status", {
    method: "PATCH", headers, body: JSON.stringify({ status: "active" })
  });
  assert.equal(reenableBob.status, 200);
  const oldBobSessionAfterReenable = await fetch(base + "/api/auth/me", { headers: { cookie: bobCookie } });
  assert.equal((await oldBobSessionAfterReenable.json()).authenticated, false, "reactivating a user must not revive previously revoked login sessions");
  const screenshot = await fetch(base + "/api/lixh-browser/sessions/123e4567-e89b-42d3-a456-426614174000/screenshot", { headers });
  assert.equal(screenshot.status, 200);
  assert.equal(screenshot.headers.get("content-type"), "image/jpeg");
  const throttledScreenshot = await fetch(base + "/api/lixh-browser/sessions/123e4567-e89b-42d3-a456-426614174000/screenshot", { headers });
  assert.equal(throttledScreenshot.status, 429);
  const tabsUrl = base + "/api/lixh-browser/sessions/123e4567-e89b-42d3-a456-426614174000/tabs";
  const tabs = await fetch(tabsUrl, { headers });
  assert.equal(tabs.status, 200);
  assert.equal((await tabs.json()).tabs[0].active, true);
  const newTab = await fetch(tabsUrl, { method: "POST", headers });
  assert.equal(newTab.status, 201);
  const tabId = "223e4567-e89b-42d3-a456-426614174000";
  const activated = await fetch(tabsUrl + "/" + tabId + "/activate", { method: "POST", headers });
  assert.equal(activated.status, 200);
  const missingTab = await fetch(tabsUrl + "/423e4567-e89b-42d3-a456-426614174000/activate", { method: "POST", headers });
  assert.equal(missingTab.status, 404);
  const ownershipAfterMissingTab = await fetch(base + "/api/lixh-browser/sessions", { headers });
  assert.equal((await ownershipAfterMissingTab.json()).sessions.length, 1, "a missing tab must not revoke the remaining owned browser session");
  const tabClosed = await fetch(tabsUrl + "/" + tabId + "/close", { method: "POST", headers });
  assert.equal(tabClosed.status, 200);
  const missingTabs = await fetch(base + "/api/lixh-browser/sessions/423e4567-e89b-42d3-a456-426614174000/tabs", { headers });
  assert.equal(missingTabs.status, 404);
  const events = await fetch(base + "/api/lixh-browser/sessions/123e4567-e89b-42d3-a456-426614174000/events", { headers });
  assert.equal(events.status, 200);
  const closed = await fetch(base + "/api/lixh-browser/sessions/123e4567-e89b-42d3-a456-426614174000/close", { method: "POST", headers });
  assert.equal(closed.status, 200);
  assert.equal(workerSessions.size, 0);
  const recreated = await fetch(base + "/api/lixh-browser/sessions", { method: "POST", headers, body: JSON.stringify({ profile: "android" }) });
  assert.equal(recreated.status, 201);
  const concurrentCreates = await Promise.all([1, 2].map(() => fetch(base + "/api/lixh-browser/sessions", {
    method: "POST", headers, body: JSON.stringify({ profile: "iphone" })
  })));
  assert.deepEqual(concurrentCreates.map(response => response.status).sort(), [201, 429],
    "per-user session capacity must remain enforced across concurrent create requests");
  const extraCreate = concurrentCreates.find(response => response.status === 201);
  const extraSessionId = (await extraCreate.json()).session.sessionId;
  const closeExtraSession = await fetch(base + "/api/lixh-browser/sessions/" + extraSessionId + "/close", {
    method: "POST", headers
  });
  assert.equal(closeExtraSession.status, 200);
  const beforeWorkerRestart = await fetch(base + "/api/lixh-browser/sessions", { headers });
  const activeInventory = (await beforeWorkerRestart.json()).sessions;
  assert.equal(activeInventory.length, 1);
  assert.equal(activeInventory[0].status, "active");

  workerInventoryStatus = 503;
  const unavailableInventory = await fetch(base + "/api/lixh-browser/sessions", { headers });
  assert.equal(unavailableInventory.status, 503);
  workerInventoryStatus = 200;
  const afterTransientInventoryFailure = await fetch(base + "/api/lixh-browser/sessions", { headers });
  assert.equal((await afterTransientInventoryFailure.json()).sessions[0].status, "active",
    "a failed inventory request must not mark live sessions lost");

  // Hold a stale Runtime snapshot after it is captured, then race a new
  // session creation against reconciliation. The shared advisory lock must
  // prevent the new session from reaching Runtime until reconciliation ends.
  let signalInventoryStarted;
  let releaseInventory;
  const inventoryStarted = new Promise(resolve => { signalInventoryStarted = resolve; });
  const inventoryRelease = new Promise(resolve => { releaseInventory = resolve; });
  inventoryGate = { started: signalInventoryStarted, releasePromise: inventoryRelease };
  const createCountBeforeRace = workerCreateRequests;
  const racingInventory = fetch(base + "/api/lixh-browser/sessions", { headers });
  await inventoryStarted;
  const racingCreate = fetch(base + "/api/lixh-browser/sessions", {
    method: "POST", headers, body: JSON.stringify({ profile: "android" })
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(workerCreateRequests, createCountBeforeRace,
    "session creation must wait while an older Runtime inventory is being reconciled");
  releaseInventory();
  const [racingInventoryResponse, racingCreateResponse] = await Promise.all([racingInventory, racingCreate]);
  inventoryGate = null;
  assert.equal(racingInventoryResponse.status, 200);
  assert.equal(racingCreateResponse.status, 201);
  const racingSessionId = (await racingCreateResponse.json()).session.sessionId;
  const afterInventoryRace = await fetch(base + "/api/lixh-browser/sessions", { headers });
  const afterRaceSessions = (await afterInventoryRace.json()).sessions;
  assert.ok(afterRaceSessions.some(session => session.sessionId === racingSessionId && session.status === "active"),
    "a session created concurrently with inventory reconciliation must remain active");
  const closeRacingSession = await fetch(base + "/api/lixh-browser/sessions/" + racingSessionId + "/close", {
    method: "POST", headers
  });
  assert.equal(closeRacingSession.status, 200, "the concurrency fixture must be closed before restart assertions");

  // Session close must serialize with inventory reconciliation just like create.
  const closeRaceCreated = await fetch(base + "/api/lixh-browser/sessions", {
    method: "POST", headers, body: JSON.stringify({ profile: "android" })
  });
  assert.equal(closeRaceCreated.status, 201);
  const closeRaceSessionId = (await closeRaceCreated.json()).session.sessionId;
  let signalCloseInventoryStarted;
  let releaseCloseInventory;
  const closeInventoryStarted = new Promise(resolve => { signalCloseInventoryStarted = resolve; });
  const closeInventoryRelease = new Promise(resolve => { releaseCloseInventory = resolve; });
  inventoryGate = { started: signalCloseInventoryStarted, releasePromise: closeInventoryRelease };
  const closeCountBeforeRace = workerCloseRequests;
  const closeRaceInventory = fetch(base + "/api/lixh-browser/sessions", { headers });
  await closeInventoryStarted;
  const closeRaceRequest = fetch(base + "/api/lixh-browser/sessions/" + closeRaceSessionId + "/close", { method: "POST", headers });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(workerCloseRequests, closeCountBeforeRace,
    "session close must wait while an older Runtime inventory is being reconciled");
  releaseCloseInventory();
  const [closeRaceInventoryResponse, closeRaceResponse] = await Promise.all([closeRaceInventory, closeRaceRequest]);
  inventoryGate = null;
  assert.equal(closeRaceInventoryResponse.status, 200);
  assert.equal(closeRaceResponse.status, 200);

  gateway.kill("SIGTERM");
  await once(gateway, "exit");
  gateway = launchGateway();
  await waitFor(base + "/health", gateway);
  const restoredIdentity = await fetch(base + "/api/auth/me", { headers: { cookie } });
  assert.equal(restoredIdentity.status, 200, "login session must survive Gateway restart");
  assert.equal((await restoredIdentity.json()).user.username, "admin");
  const restoredOwnership = await fetch(base + "/api/lixh-browser/sessions", { headers });
  assert.equal((await restoredOwnership.json()).sessions.length, 1, "browser session ownership must survive Gateway restart");

  workerSessions.clear();
  workerInstanceId = "623e4567-e89b-42d3-a456-426614174000"; // A new process incarnation proves the Runtime restarted.
  const afterWorkerRestart = await fetch(base + "/api/lixh-browser/sessions", { headers });
  assert.equal(afterWorkerRestart.status, 200);
  const lostInventory = (await afterWorkerRestart.json()).sessions;
  assert.equal(lostInventory.length, 1, "lost sessions remain visible as durable history");
  assert.equal(lostInventory[0].status, "lost", "a new Runtime incarnation must mark old contexts lost, not closed");
  const lostSessionControl = await fetch(base + "/api/lixh-browser/sessions/" + lostInventory[0].sessionId + "/actions", {
    method: "POST", headers,
    body: JSON.stringify({ action: "click", selector: "#button" })
  });
  assert.equal(lostSessionControl.status, 404, "lost sessions must reject all browser controls");
  const closeLostSession = await fetch(base + "/api/lixh-browser/sessions/" + lostInventory[0].sessionId + "/close", {
    method: "POST", headers
  });
  assert.equal(closeLostSession.status, 200, "the owner must be able to close a lost session without contacting Runtime");
  const afterClosingLostSession = await fetch(base + "/api/lixh-browser/sessions", { headers });
  assert.deepEqual((await afterClosingLostSession.json()).sessions, []);
  // Disabling an OAuth client must revoke every token family and consent
  // through the public Gateway administration API, not only in Store tests.
  const disabledClientResponse = await fetch(base + "/api/admin/oauth-clients/" + oauthClient.id + "/status", {
    method: "PATCH", headers,
    body: JSON.stringify({ status: "disabled" })
  });
  assert.equal(disabledClientResponse.status, 200);
  assert.equal((await disabledClientResponse.json()).client.status, "disabled");

  const disabledAccessTokenValidation = await fetch(base + "/api/oauth/validate", { headers: oauthHeaders });
  assert.equal(disabledAccessTokenValidation.status, 401);
  assert.equal((await disabledAccessTokenValidation.json()).active, false,
    "access tokens issued to a disabled OAuth client must immediately become inactive");

  const disabledClientApiAccess = await fetch(base + "/api/lixh-browser/sessions", { headers: oauthHeaders });
  assert.equal(disabledClientApiAccess.status, 401,
    "a previously issued access token must no longer authorize Gateway APIs after client disablement");

  const disabledRefreshToken = await fetch(base + "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: oauthClient.id,
      refresh_token: initialTokens.refresh_token,
      resource: "https://resource.example/mcp"
    })
  });
  assert.equal(disabledRefreshToken.status, 401);
  assert.equal((await disabledRefreshToken.json()).error, "invalid_client",
    "refresh tokens belonging to a disabled OAuth client must not be rotated");

  const logout = await fetch(base + "/api/auth/logout", { method: "POST", headers });
  assert.equal(logout.status, 200);
  const afterLogout = await fetch(base + "/api/lixh-browser/sessions", { headers: { cookie } });
  assert.equal(afterLogout.status, 401);

  for (let i = 0; i < 8; i++) {
    const attempt = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ password: "wrong" })
    });
    assert.equal(attempt.status, 401, `failed login attempt ${i + 1} should be counted`);
  }
  const lockedOut = await fetch(base + "/api/auth/login", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ password: "admin-password-strong" })
  });

  assert.equal(lockedOut.status, 429, "the ninth attempt must be rate limited");

  // Restart with a short TTL only after the main integration flow is complete.
  // Hold an explicit close inside its transaction while the TTL sweeper wakes;
  // the sweeper must wait on the shared lifecycle lock and must not overwrite
  // the user's final closed state with expired.
  gateway.kill("SIGTERM");
  await once(gateway, "exit");
  gateway = launchGateway({
    LIXH_BROWSER_SESSION_IDLE_TTL_SECONDS: "1",
    LIXH_BROWSER_SESSION_ABSOLUTE_TTL_SECONDS: "1",
    LIXH_BROWSER_SESSION_CLEANUP_INTERVAL_SECONDS: "2"
  });
  await waitFor(base + "/health", gateway);
  await new Promise(resolve => setTimeout(resolve, 2_100)); // let the first empty sweep finish

  const expiryLogin = await fetch(base + "/api/auth/login", {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ password: "admin-password-strong" })
  });
  assert.equal(expiryLogin.status, 200);
  const expiryCookie = expiryLogin.headers.get("set-cookie").split(";")[0];
  const expiryHeaders = { cookie: expiryCookie, origin, "content-type": "application/json" };
  const expiryCreated = await fetch(base + "/api/lixh-browser/sessions", {
    method: "POST", headers: expiryHeaders, body: JSON.stringify({ profile: "android" })
  });
  assert.equal(expiryCreated.status, 201);
  const expirySessionId = (await expiryCreated.json()).session.sessionId;

  let signalExpiryCloseStarted;
  let releaseExpiryClose;
  const expiryCloseStarted = new Promise(resolve => { signalExpiryCloseStarted = resolve; });
  const expiryCloseRelease = new Promise(resolve => { releaseExpiryClose = resolve; });
  closeGate = { started: signalExpiryCloseStarted, releasePromise: expiryCloseRelease };
  const expiryCloseRequest = fetch(base + "/api/lixh-browser/sessions/" + expirySessionId + "/close", {
    method: "POST", headers: expiryHeaders
  });
  await expiryCloseStarted;
  await new Promise(resolve => setTimeout(resolve, 2_200)); // the TTL sweep now contends for the close transaction lock

  const lifecyclePool = new Pool({ connectionString: process.env.LIXH_BROWSER_DATABASE_URL });
  try {
    const stateWhileCloseOwnsLock = await lifecyclePool.query(
      "SELECT lifecycle_state FROM browser_session_ownership WHERE worker_session_id = $1",
      [expirySessionId]
    );
    assert.equal(stateWhileCloseOwnsLock.rows[0]?.lifecycle_state, "active",
      "TTL must not transition a session while its explicit close is in progress");

    releaseExpiryClose();
    const expiryCloseResponse = await expiryCloseRequest;
    closeGate = null;
    assert.equal(expiryCloseResponse.status, 200);
    await new Promise(resolve => setTimeout(resolve, 2_200)); // allow the queued TTL sweep to finish
    const finalLifecycle = await lifecyclePool.query(
      "SELECT lifecycle_state FROM browser_session_ownership WHERE worker_session_id = $1",
      [expirySessionId]
    );
    assert.equal(finalLifecycle.rows[0]?.lifecycle_state, "closed",
      "the user's explicit close must win over a concurrently queued TTL sweep");
    assert.equal(workerClosedSessions.has(expirySessionId), true);
  } finally {
    releaseExpiryClose();
    closeGate = null;
    await lifecyclePool.end();
  }

  const passwordChangeBrowserSession = await fetch(base + "/api/lixh-browser/sessions", {
    method: "POST", headers: expiryHeaders, body: JSON.stringify({ profile: "android" })
  });
  assert.equal(passwordChangeBrowserSession.status, 201);
  const passwordChangeSessionId = (await passwordChangeBrowserSession.json()).session.sessionId;

  const wrongCurrentPassword = await fetch(base + "/api/auth/password", {
    method: "POST", headers: expiryHeaders,
    body: JSON.stringify({ currentPassword: "incorrect-current-password", newPassword: "admin-password-rotated-strong" })
  });
  assert.equal(wrongCurrentPassword.status, 400);
  assert.equal((await wrongCurrentPassword.json()).error, "Current password is incorrect");

  const weakNewPassword = await fetch(base + "/api/auth/password", {
    method: "POST", headers: expiryHeaders,
    body: JSON.stringify({ currentPassword: "admin-password-strong", newPassword: "short" })
  });
  assert.equal(weakNewPassword.status, 400);

  const passwordChange = await fetch(base + "/api/auth/password", {
    method: "POST", headers: expiryHeaders,
    body: JSON.stringify({ currentPassword: "admin-password-strong", newPassword: "admin-password-rotated-strong" })
  });
  assert.equal(passwordChange.status, 200);
  assert.equal((await passwordChange.json()).reauthenticationRequired, true);
  assert.match(passwordChange.headers.get("set-cookie"), /Max-Age=0/);

  const oldSessionAfterPasswordChange = await fetch(base + "/api/auth/me", { headers: { cookie: expiryHeaders.cookie } });
  assert.equal((await oldSessionAfterPasswordChange.json()).authenticated, false,
    "password change must revoke the current and all other Console login sessions");
  assert.equal(workerClosedSessions.has(passwordChangeSessionId), true,
    "password change must close active browser sessions owned by the account");

  const oldPasswordLogin = await fetch(base + "/api/auth/login", {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ password: "admin-password-strong" })
  });
  assert.equal(oldPasswordLogin.status, 401);
  const newPasswordLogin = await fetch(base + "/api/auth/login", {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ password: "admin-password-rotated-strong" })
  });
  assert.equal(newPasswordLogin.status, 200);
  const rotatedCookie = newPasswordLogin.headers.get("set-cookie").split(";")[0];
  const rotatedIdentity = await fetch(base + "/api/auth/me", { headers: { cookie: rotatedCookie } });
  assert.equal((await rotatedIdentity.json()).authenticated, true);
});
