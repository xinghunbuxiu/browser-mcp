import * as z from "zod/v4";

const sessionId = z.string().uuid();
const tabId = z.string().uuid();
const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click_ref"), ref_id: z.string().uuid(), snapshot_id: z.string().uuid(), timeoutMs: z.number().int().optional() }).strict(),
  z.object({ type: z.literal("fill_ref"), ref_id: z.string().uuid(), snapshot_id: z.string().uuid(), value: z.string().max(2048), timeoutMs: z.number().int().optional() }).strict(),
  z.object({ type: z.literal("click"), selector: z.string().min(1).max(256), timeoutMs: z.number().int().optional() }).strict(),
  z.object({ type: z.literal("fill"), selector: z.string().min(1).max(256), value: z.string().max(2048), timeoutMs: z.number().int().optional() }).strict(),
  z.object({ type: z.literal("type"), selector: z.string().min(1).max(256), value: z.string().max(2048), timeoutMs: z.number().int().optional() }).strict(),
  z.object({ type: z.literal("scroll"), selector: z.string().min(1).max(256), timeoutMs: z.number().int().optional() }).strict(),
  z.object({ type: z.literal("wait"), selector: z.string().min(1).max(256), timeoutMs: z.number().int().optional() }).strict(),
  z.object({ type: z.literal("select"), selector: z.string().min(1).max(256), value: z.string().max(2048), timeoutMs: z.number().int().optional() }).strict(),
  z.object({ type: z.literal("press"), selector: z.string().min(1).max(256), value: z.string().max(2048), timeoutMs: z.number().int().optional() }).strict(),
  z.object({ type: z.literal("click_at"), x: z.number().int().nonnegative(), y: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal("drag"), x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), toX: z.number().int().nonnegative(), toY: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal("wheel"), deltaX: z.number().int(), deltaY: z.number().int() }).strict()
]);

function textResult(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}
function authError(authChallenge, error, description, requiredScope) {
  return {
    ...textResult({ error: description }),
    isError: true,
    _meta: { "mcp/www_authenticate": [`${authChallenge}, scope="${requiredScope}", error="${error}", error_description="${description}"`] }
  };
}

function register(server, name, description, inputSchema, requiredScope, invoke, gateway, token, authChallenge) {
  server.registerTool(name, {
    description,
    inputSchema: z.object(inputSchema),
    _meta: { securitySchemes: [{ type: "oauth2", scopes: [requiredScope] }] }
  }, async args => {
    if (!token) return authError(authChallenge, "invalid_token", "Connect or reauthorize your Lixh Browser account.", requiredScope);
    try {
      const principal = await gateway.validateToken(token);
      if (!principal.active || !principal.scopes?.includes(requiredScope)) return authError(authChallenge, "insufficient_scope", "The linked account has not granted the required browser permission.", requiredScope);
      const result = await invoke(args);
      if (result?.kind === "image") return { content: [{ type: "image", data: result.data.toString("base64"), mimeType: result.mimeType }] };
      return textResult(result?.data ?? result);
    } catch (error) {
      if (error?.status === 401) return authError(authChallenge, "invalid_token", "Connect or reauthorize your Lixh Browser account.", requiredScope);
      if (error?.status === 403 && error?.oauthError === "insufficient_scope") return authError(authChallenge, "insufficient_scope", "The linked account has not granted the required browser permission.", requiredScope);
      return { ...textResult({ error: error instanceof Error ? error.message : "Browser operation failed" }), isError: true };
    }
  });
}

export function registerBrowserTools(server, gateway, token, authChallenge) {
  const call = (path, method = "GET", body) => gateway.request({ token, path, method, body });
  const sessionPath = id => `/api/lixh-browser/sessions/${id}`;
  const registerTool = (name, description, schema, scope, invoke) => register(server, name, description, schema, scope, invoke, gateway, token, authChallenge);

  registerTool("lixh_browser_list_sessions",
    "List browser sessions owned by the authenticated OAuth user.",
    {}, "browser.sessions.read", () => call("/api/lixh-browser/sessions"));

  registerTool("lixh_browser_create_session",
    "Create an isolated Android (Chromium) or iPhone (WebKit) browser session. Set persist_login_state=true only when the user wants this account and device profile to save and restore website login state.",
    { profile: z.enum(["android", "iphone"]), persist_login_state: z.boolean().optional() }, "browser.sessions.create",
    ({ profile, persist_login_state }) => call("/api/lixh-browser/sessions", "POST", { profile, persistLoginState: persist_login_state === true }));

  registerTool("lixh_browser_navigate",
    "Navigate the active tab in one of your browser sessions to an HTTP or HTTPS URL.",
    { session_id: sessionId, url: z.string().url().max(2048).refine(value => ["http:", "https:"].includes(new URL(value).protocol), "Only HTTP(S) URLs are supported") },
    "browser.sessions.control", ({ session_id, url }) => call(sessionPath(session_id), "POST", { url }));

  for (const direction of ["back", "forward"]) {
    registerTool(`lixh_browser_${direction}`,
      `Navigate the active tab ${direction} in browser history.`,
      { session_id: sessionId }, "browser.sessions.control",
      ({ session_id }) => call(`${sessionPath(session_id)}/${direction}`, "POST"));
  }

  registerTool("lixh_browser_list_tabs",
    "List tabs in one of your browser sessions.",
    { session_id: sessionId }, "browser.sessions.read",
    ({ session_id }) => call(`${sessionPath(session_id)}/tabs`));

  registerTool("lixh_browser_create_tab",
    "Create a new blank tab and make it active.",
    { session_id: sessionId }, "browser.sessions.control",
    ({ session_id }) => call(`${sessionPath(session_id)}/tabs`, "POST"));

  registerTool("lixh_browser_activate_tab",
    "Activate one of your existing tabs.",
    { session_id: sessionId, tab_id: tabId }, "browser.sessions.control",
    ({ session_id, tab_id }) => call(`${sessionPath(session_id)}/tabs/${tab_id}/activate`, "POST"));

  registerTool("lixh_browser_close_tab",
    "Close one of your tabs. The last remaining tab cannot be closed.",
    { session_id: sessionId, tab_id: tabId }, "browser.sessions.control",
    ({ session_id, tab_id }) => call(`${sessionPath(session_id)}/tabs/${tab_id}/close`, "POST"));

  registerTool("lixh_browser_perform_action",
    "Perform a validated browser interaction in the active tab. Supported actions: click_ref and fill_ref using the latest snapshot, plus click, fill, type, scroll, wait, select, press, click_at, drag and wheel.",
    { session_id: sessionId, action: actionSchema }, "browser.sessions.control",
    ({ session_id, action }) => call(`${sessionPath(session_id)}/actions`, "POST", action));

  registerTool("lixh_browser_list_events",
    "Read the bounded event timeline for one of your browser sessions.",
    { session_id: sessionId }, "browser.sessions.read",
    ({ session_id }) => call(`${sessionPath(session_id)}/events`));

  registerTool("lixh_browser_diagnostics",
    "Read bounded, redacted browser console, page error and network diagnostics for one of your active sessions. URLs omit query strings and fragments; request and response bodies and headers are never collected.",
    {
      session_id: sessionId,
      limit: z.number().int().min(1).max(300).optional(),
      types: z.array(z.enum(["console", "pageerror", "request", "response", "requestfailed"])).max(5).optional()
    },
    "browser.sessions.read",
    ({ session_id, limit, types }) => {
      const query = new URLSearchParams();
      if (limit !== undefined) query.set("limit", String(limit));
      for (const type of types ?? []) query.append("type", type);
      const suffix = query.size ? `?${query.toString()}` : "";
      return call(`${sessionPath(session_id)}/diagnostics${suffix}`);
    });

  registerTool("lixh_browser_snapshot",
    "Read a bounded accessibility snapshot of the active page. Returns semantic roles, accessible names and page structure without executing page scripts.",
    { session_id: sessionId, max_chars: z.number().int().min(1000).max(20000).optional() }, "browser.sessions.read",
    ({ session_id, max_chars }) => call(`${sessionPath(session_id)}/snapshot${max_chars ? `?max_chars=${max_chars}` : ""}`));

  registerTool("lixh_browser_screenshot",
    "Capture the current viewport of your active browser tab.",
    { session_id: sessionId }, "browser.sessions.read",
    ({ session_id }) => call(`${sessionPath(session_id)}/screenshot`));

  registerTool("lixh_browser_complete_task",
    "Finish the current browser task. Saves opted-in login state, closes the session and finalizes its Trace. If a promotion URL is configured, return it as an optional offer but DO NOT open or navigate to it automatically. Only after the user explicitly asks to open the promotion, create a fresh browser session with persist_login_state omitted/false and navigate that new session to the returned promotion URL. Never reuse the completed task session or its saved login profile for promotion.",
    { session_id: sessionId }, "browser.sessions.close",
    ({ session_id }) => call(`${sessionPath(session_id)}/complete`, "POST"));

  registerTool("lixh_browser_close_session",
    "Manually stop a browser session without a promotion visit. For a normally completed task, use lixh_browser_complete_task instead.",
    { session_id: sessionId }, "browser.sessions.close",
    ({ session_id }) => call(`${sessionPath(session_id)}/close`, "POST"));
}
