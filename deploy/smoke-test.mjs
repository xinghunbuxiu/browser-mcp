import { request as httpRequest } from "node:http";
import { createHash } from "node:crypto";

const baseUrl = process.env.LIXH_SMOKE_BASE_URL ?? "http://127.0.0.1:4173";
const origin = "https://browser.test";

function httpCall(path, method = "GET", cookie, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const request = httpRequest(new URL(path, baseUrl), {
      method,
      headers: {
        host: "browser.test",
        origin,
        "x-forwarded-proto": "https",
        ...(payload ? {
          "content-type": "application/json",
          "content-length": payload.length
        } : {}),
        ...(cookie ? { cookie } : {}),
        ...extraHeaders
      }
    }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks)
      }));
    });
    request.setTimeout(45_000, () => request.destroy(new Error(`${method} ${path} timed out`)));
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

function httpFormCall(path, params, cookie) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(params.toString());
    const request = httpRequest(new URL(path, baseUrl), {
      method: "POST",
      headers: {
        host: "browser.test",
        origin,
        "x-forwarded-proto": "https",
        "content-type": "application/x-www-form-urlencoded",
        "content-length": payload.length,
        ...(cookie ? { cookie } : {})
      }
    }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks)
      }));
    });
    request.setTimeout(45_000, () => request.destroy(new Error(`POST ${path} timed out`)));
    request.on("error", reject);
    request.write(payload);
    request.end();
  });
}

async function waitForStack() {
  let lastError;
  for (let attempt = 0; attempt < 90; attempt += 1) {
    try {
      const response = await httpCall("/health");
      if (response.status === 200) return;
      lastError = new Error(`health returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  throw new Error(`stack did not become healthy: ${lastError instanceof Error ? lastError.message : "unknown error"}`);
}

async function jsonRequest(path, method, cookie, body) {
  const response = await httpCall(path, method, cookie, body);
  let data = {};
  try { data = JSON.parse(response.body.toString("utf8")); } catch {}
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`${method} ${path} failed (${response.status}): ${data.error ?? response.body.toString("utf8").slice(0, 300)}`);
  }
  return { data, headers: response.headers };
}

await waitForStack();
process.stdout.write("Console ingress health check passed.\n");

const login = await jsonRequest("/api/auth/login", "POST", null, {
  username: process.env.LIXH_BROWSER_BOOTSTRAP_USERNAME ?? "admin",
  password: process.env.LIXH_BROWSER_BOOTSTRAP_PASSWORD
});
const setCookie = login.headers["set-cookie"] ?? [];
const sessionCookie = setCookie.map(value => value.split(";")[0]).find(value => value.startsWith("lixh_browser_console="));
if (!sessionCookie) throw new Error("Gateway did not issue the Console session cookie");
process.stdout.write("Gateway login passed.\n");

const discovery = await jsonRequest("/.well-known/oauth-authorization-server", "GET", null);
if (discovery.data.client_id_metadata_document_supported !== false ||
    discovery.data.registration_endpoint !== "https://browser.test/oauth/register") {
  throw new Error("OAuth discovery did not advertise DCR-only client registration");
}
const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
const registration = await jsonRequest("/oauth/register", "POST", null, {
  client_name: "ChatGPT",
  application_type: "web",
  redirect_uris: [redirectUri],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
  scope: "offline_access browser.sessions.read browser.sessions.create browser.sessions.control browser.sessions.close"
});
const clientId = registration.data.client_id;
if (typeof clientId !== "string" || !clientId.startsWith("lixh_") || registration.data.client_secret !== undefined) {
  throw new Error("DCR did not issue a persistent public client identifier");
}
const oauthQuery = new URLSearchParams({
  response_type: "code",
  client_id: clientId,
  redirect_uri: redirectUri,
  state: "lixh-compose-smoke-state-2026",
  code_challenge: createHash("sha256").update("A".repeat(43)).digest("base64url"),
  code_challenge_method: "S256",
  scope: "offline_access browser.sessions.read browser.sessions.create browser.sessions.control browser.sessions.close",
  resource: process.env.LIXH_BROWSER_RESOURCE_AUDIENCE
});
const authorization = await httpCall("/oauth/authorize?" + oauthQuery.toString(), "GET", sessionCookie);
const authorizationHtml = authorization.body.toString("utf8");
if (authorization.status !== 200 ||
    !authorizationHtml.includes("Authorize application") ||
    !authorizationHtml.includes("ChatGPT")) {
  throw new Error(`DCR OAuth consent page failed: ${authorization.status} ${authorizationHtml.slice(0, 300)}`);
}
process.stdout.write("OAuth DCR registration and consent page passed without ChatGPT-domain access.\\n");

const requestIdMatch = authorizationHtml.match(/name="request_id" value="([^"]+)"/);
if (!requestIdMatch) throw new Error("OAuth consent request did not contain a request identifier");
const consent = await httpFormCall("/oauth/authorize/consent", new URLSearchParams({
  request_id: requestIdMatch[1],
  decision: "approve"
}), sessionCookie);
if (consent.status !== 302 || typeof consent.headers.location !== "string") {
  throw new Error(`OAuth consent did not return an authorization redirect: ${consent.status}`);
}
const callback = new URL(consent.headers.location);
const authorizationCode = callback.searchParams.get("code");
if (!authorizationCode || callback.searchParams.get("state") !== "lixh-compose-smoke-state-2026") {
  throw new Error("OAuth authorization code or state validation failed");
}
const tokenResponse = await httpFormCall("/oauth/token", new URLSearchParams({
  grant_type: "authorization_code",
  code: authorizationCode,
  redirect_uri: redirectUri,
  client_id: clientId,
  code_verifier: "A".repeat(43),
  resource: process.env.LIXH_BROWSER_RESOURCE_AUDIENCE
}));
let tokenData = {};
try { tokenData = JSON.parse(tokenResponse.body.toString("utf8")); } catch {}
if (tokenResponse.status !== 200 || tokenData.token_type !== "Bearer" ||
    typeof tokenData.access_token !== "string" || typeof tokenData.refresh_token !== "string") {
  throw new Error(`OAuth authorization-code exchange failed: ${tokenResponse.status} ${tokenResponse.body.toString("utf8").slice(0, 300)}`);
}
process.stdout.write("OAuth DCR consent, authorization code and token exchange passed.\\n");


function parseMcpPayload(response) {
  const text = response.body.toString("utf8");
  const eventData = text.split(/\r?\n/).find(line => line.startsWith("data: "));
  return JSON.parse(eventData ? eventData.slice(6) : text);
}

let mcpSessionId;
let mcpRequestId = 1;
async function callMcp(method, params, { initialize = false } = {}) {
  const response = await httpCall("/mcp", "POST", null, {
    jsonrpc: "2.0",
    id: mcpRequestId++,
    method,
    ...(params === undefined ? {} : { params })
  }, {
    authorization: `Bearer ${tokenData.access_token}`,
    accept: "application/json, text/event-stream",
    ...(mcpSessionId ? { "mcp-session-id": mcpSessionId } : {}),
    ...(!initialize ? { "mcp-protocol-version": "2025-03-26" } : {})
  });
  if (response.status !== 200) {
    throw new Error(`MCP ${method} failed: ${response.status} ${response.body.toString("utf8").slice(0, 400)}`);
  }
  if (initialize) {
    const sessionHeader = response.headers["mcp-session-id"];
    mcpSessionId = typeof sessionHeader === "string" && sessionHeader ? sessionHeader : null;
  }
  return parseMcpPayload(response);
}

const initialize = await callMcp("initialize", {
  protocolVersion: "2025-03-26",
  capabilities: {},
  clientInfo: { name: "lixh-compose-smoke", version: "0.1.0" }
}, { initialize: true });
if (initialize.result?.serverInfo?.name !== "lixh-browser-mcp-server") {
  throw new Error("MCP initialize response identified an unexpected server");
}
await httpCall("/mcp", "POST", null, {
  jsonrpc: "2.0",
  method: "notifications/initialized"
}, {
  authorization: `Bearer ${tokenData.access_token}`,
  accept: "application/json, text/event-stream",
  ...(mcpSessionId ? { "mcp-session-id": mcpSessionId } : {}),
  "mcp-protocol-version": "2025-03-26"
});
const listedTools = await callMcp("tools/list", {});
const toolNames = (listedTools.result?.tools ?? []).map(tool => tool.name);
if (!toolNames.includes("lixh_browser_create_session") ||
    !toolNames.includes("lixh_browser_navigate") ||
    !toolNames.includes("lixh_browser_snapshot") ||
    !toolNames.includes("lixh_browser_diagnostics") ||
    !toolNames.includes("lixh_browser_perform_action") ||
    !toolNames.includes("lixh_browser_screenshot") ||
    !toolNames.includes("lixh_browser_complete_task")) {
  throw new Error("MCP tool catalog is missing required browser operations");
}
process.stdout.write("MCP initialize and browser tool discovery passed.\n");

async function callBrowserTool(name, args) {
  const result = await callMcp("tools/call", { name, arguments: args });
  if (result.result?.isError) {
    throw new Error(`MCP tool ${name} failed: ${result.result.content?.[0]?.text ?? "unknown error"}`);
  }
  const content = result.result?.content?.[0]?.text;
  if (typeof content !== "string") throw new Error(`MCP tool ${name} returned no text result`);
  return JSON.parse(content);
}

const mcpCreated = await callBrowserTool("lixh_browser_create_session", { profile: "android" });
const mcpBrowserSessionId = mcpCreated.session?.sessionId;
if (typeof mcpBrowserSessionId !== "string") throw new Error("MCP did not create a Browser Runtime session");
const mcpNavigation = await callBrowserTool("lixh_browser_navigate", {
  session_id: mcpBrowserSessionId,
  url: "https://example.com/"
});
if (mcpNavigation.event?.outcome !== "success") throw new Error("MCP browser navigation did not succeed");
const mcpDiagnostics = await callBrowserTool("lixh_browser_diagnostics", {
  session_id: mcpBrowserSessionId,
  limit: 100,
  types: ["request", "response"]
});
if (!Array.isArray(mcpDiagnostics.diagnostics) ||
    !mcpDiagnostics.diagnostics.some(event => event.type === "request") ||
    !mcpDiagnostics.diagnostics.some(event => event.type === "response") ||
    mcpDiagnostics.diagnostics.some(event => event.url?.includes("?") || event.url?.includes("#"))) {
  throw new Error("MCP browser diagnostics did not return redacted request/response events");
}
const mcpSnapshot = await callBrowserTool("lixh_browser_snapshot", { session_id: mcpBrowserSessionId });
const pageSnapshot = mcpSnapshot.snapshot && typeof mcpSnapshot.snapshot === "object"
  ? mcpSnapshot.snapshot
  : mcpSnapshot;
if (!pageSnapshot || typeof pageSnapshot.snapshot !== "string" || pageSnapshot.snapshot.length === 0 ||
    typeof pageSnapshot.snapshotId !== "string" || !Array.isArray(pageSnapshot.references) ||
    pageSnapshot.references.length === 0) {
  throw new Error("MCP accessibility snapshot did not return page structure and element references");
}
const informationLink = pageSnapshot.references.find(reference => reference.role === "link");
if (!informationLink) throw new Error("MCP accessibility snapshot did not expose a link reference");
const referenceAction = await callBrowserTool("lixh_browser_perform_action", {
  session_id: mcpBrowserSessionId,
  action: { type: "click_ref", ref_id: informationLink.id, snapshot_id: pageSnapshot.snapshotId }
});
if (referenceAction.event?.outcome !== "success") throw new Error("MCP element-reference click did not succeed");
const mcpScreenshot = await callMcp("tools/call", {
  name: "lixh_browser_screenshot",
  arguments: { session_id: mcpBrowserSessionId }
});
const screenshotContent = mcpScreenshot.result?.content?.[0];
if (screenshotContent?.type !== "image" || screenshotContent.mimeType !== "image/jpeg" ||
    typeof screenshotContent.data !== "string" || Buffer.from(screenshotContent.data, "base64").length < 100) {
  throw new Error("MCP screenshot tool did not return a valid JPEG image");
}
await callBrowserTool("lixh_browser_close_session", { session_id: mcpBrowserSessionId });
process.stdout.write("GPT-facing MCP tool calls passed: create -> navigate -> accessibility snapshot -> click by element reference -> screenshot -> close.\n");

const created = await jsonRequest("/api/lixh-browser/sessions", "POST", sessionCookie, { profile: "android" });
const browserSessionId = created.data.session?.sessionId;
if (typeof browserSessionId !== "string") throw new Error("Browser Runtime did not create a session");
process.stdout.write("Browser session creation passed.\n");

try {
  const navigation = await jsonRequest(
    `/api/lixh-browser/sessions/${browserSessionId}`,
    "POST",
    sessionCookie,
    { url: "https://example.com/" }
  );
  if (navigation.data.event?.outcome !== "success") {
    throw new Error("Browser Runtime navigation did not succeed");
  }
  process.stdout.write("Browser navigation through egress proxy passed.\n");

  const tabs = await jsonRequest(
    `/api/lixh-browser/sessions/${browserSessionId}/tabs`,
    "GET",
    sessionCookie
  );
  if (!Array.isArray(tabs.data.tabs) || tabs.data.tabs.length < 1 ||
      !tabs.data.tabs[0].url.startsWith("https://example.com")) {
    throw new Error("Gateway did not return the navigated browser tab");
  }
  process.stdout.write("Browser tab query passed.\n");

  const screenshot = await httpCall(
    `/api/lixh-browser/sessions/${browserSessionId}/screenshot`,
    "GET",
    sessionCookie
  );
  if (screenshot.status !== 200 || !String(screenshot.headers["content-type"] ?? "").startsWith("image/jpeg")) {
    throw new Error(`Browser screenshot request failed: ${screenshot.status}`);
  }
  if (screenshot.body.length < 100) throw new Error("Browser screenshot is unexpectedly empty");

  process.stdout.write("Compose E2E passed: login -> Gateway -> Browser Runtime -> HTTPS egress -> screenshot.\n");
} finally {
  await jsonRequest(
    `/api/lixh-browser/sessions/${browserSessionId}/close`,
    "POST",
    sessionCookie
  ).catch(() => undefined);
  const traceManifestResponse = await httpCall(
    `/api/lixh-browser/sessions/${browserSessionId}/artifacts`,
    "GET",
    sessionCookie
  );
  if (traceManifestResponse.status !== 200) {
    throw new Error(`Closed browser trace manifest request failed: ${traceManifestResponse.status}`);
  }
  const traceManifest = JSON.parse(traceManifestResponse.body.toString("utf8")).manifest;
  if (traceManifest?.sessionId !== browserSessionId || !traceManifest.traceAvailable ||
      !Array.isArray(traceManifest.events) || !Array.isArray(traceManifest.diagnostics)) {
    throw new Error("Closed browser trace manifest is incomplete");
  }
  const traceZipResponse = await httpCall(
    `/api/lixh-browser/sessions/${browserSessionId}/artifacts/trace.zip`,
    "GET",
    sessionCookie
  );
  if (traceZipResponse.status !== 200 ||
      !String(traceZipResponse.headers["content-type"] ?? "").includes("application/zip") ||
      traceZipResponse.body.subarray(0, 2).toString("ascii") !== "PK") {
    throw new Error("Closed browser Playwright trace ZIP could not be downloaded");
  }
}

const rotatedPassword = "lixh-ci-rotated-password-2026";
const passwordChange = await jsonRequest("/api/auth/password", "POST", sessionCookie, {
  currentPassword: process.env.LIXH_BROWSER_BOOTSTRAP_PASSWORD,
  newPassword: rotatedPassword
});
if (passwordChange.data.passwordChanged !== true ||
    passwordChange.data.reauthenticationRequired !== true ||
    !String(passwordChange.headers["set-cookie"] ?? []).includes("Max-Age=0")) {
  throw new Error("Console password change did not revoke the current login session");
}
const oldSessionIdentity = await httpCall("/api/auth/me", "GET", sessionCookie);
if (JSON.parse(oldSessionIdentity.body.toString("utf8")).authenticated !== false) {
  throw new Error("Password change did not revoke the previous Console session");
}
const revokedOAuthToken = await httpCall("/api/oauth/validate", "GET", null, undefined, {
  authorization: `Bearer ${tokenData.access_token}`
});
if (revokedOAuthToken.status !== 401 ||
    JSON.parse(revokedOAuthToken.body.toString("utf8")).active !== false) {
  throw new Error("Password change did not revoke the user's existing OAuth access token");
}
const oldPasswordLogin = await httpCall("/api/auth/login", "POST", null, {
  username: process.env.LIXH_BROWSER_BOOTSTRAP_USERNAME ?? "admin",
  password: process.env.LIXH_BROWSER_BOOTSTRAP_PASSWORD
});
if (oldPasswordLogin.status !== 401) throw new Error("Old password still authenticates after password change");
const newPasswordLogin = await jsonRequest("/api/auth/login", "POST", null, {
  username: process.env.LIXH_BROWSER_BOOTSTRAP_USERNAME ?? "admin",
  password: rotatedPassword
});
const rotatedCookie = (newPasswordLogin.headers["set-cookie"] ?? [])
  .map(value => value.split(";")[0])
  .find(value => value.startsWith("lixh_browser_console="));
if (!rotatedCookie) throw new Error("New password did not establish a fresh Console session");
const rotatedIdentity = await httpCall("/api/auth/me", "GET", rotatedCookie);
if (JSON.parse(rotatedIdentity.body.toString("utf8")).authenticated !== true) {
  throw new Error("New password could not establish an authenticated Console session");
}
process.stdout.write("Compose E2E passed: password change -> revoke old Console/OAuth credentials -> authenticate with new password.\n");
