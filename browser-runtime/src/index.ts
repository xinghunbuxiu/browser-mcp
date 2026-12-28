import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { SessionManager, type DeviceProfile } from "./session-manager.js";

const manager = new SessionManager();
void manager.pruneArtifacts().catch(() => undefined);
const artifactCleanupInterval = setInterval(() => {
  void manager.pruneArtifacts().catch(() => undefined);
}, 15 * 60 * 1000);
artifactCleanupInterval.unref();
const workerInstanceId = randomUUID();
const runtimeStartedAt = new Date().toISOString();
const token = process.env.LIXH_BROWSER_WORKER_TOKEN;
const port = Number(process.env.PORT ?? 4318);
const host = process.env.LIXH_BROWSER_WORKER_HOST ?? "127.0.0.1";
const maxBodyBytes = 8 * 1024;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(JSON.stringify(body));
}

function sendImage(res: ServerResponse, status: number, data: Buffer): void {
  res.writeHead(status, {
    "content-type": "image/jpeg",
    "cache-control": "no-store, no-cache, must-revalidate",
    "x-content-type-options": "nosniff",
    "content-length": data.length
  });
  res.end(data);
}

function authorized(req: IncomingMessage): boolean {
  if (!token) return false;
  const supplied = req.headers.authorization;
  if (!supplied?.startsWith("Bearer ")) return false;
  const candidate = Buffer.from(supplied.slice(7));
  const expected = Buffer.from(token);
  return candidate.length === expected.length && candidate.length > 0 &&
    timingSafeEqual(candidate, expected);
}

function timingSafeEqual(a: Buffer, b: Buffer): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBodyBytes) throw new Error("request body too large");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://worker.local");
  if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/healthz")) {
    send(res, 200, { ok: true, service: "lixh-browser-worker", node: process.version, workerInstanceId, startedAt: runtimeStartedAt, uptimeSeconds: Math.floor(process.uptime()) });
    return;
  }
  if (req.method === "GET" && url.pathname === "/readyz") {
    const ready = Boolean(token) && (process.env.NODE_ENV !== "production" || Boolean(process.env.LIXH_BROWSER_EGRESS_PROXY));
    send(res, ready ? 200 : 503, { ready, service: "lixh-browser-worker", ...(ready ? {} : { reason: !token ? "worker token is not configured" : "production Egress proxy is not configured" }) });
    return;
  }
  if (!authorized(req)) {
    send(res, token ? 401 : 503, { error: token ? "unauthorized" : "worker token is not configured" });
    return;
  }

  if (req.method === "GET" && url.pathname === "/v1/diagnostics/runtime") {
    send(res, 200, await manager.runtimeSnapshot(workerInstanceId, runtimeStartedAt));
    return;
  }

  if (req.method === "GET" && url.pathname === "/v1/sessions") {
    send(res, 200, { workerInstanceId, sessions: manager.listSessions() });
    return;
  }

  if (req.method === "POST" && url.pathname === "/v1/sessions") {
    try {
      const body = await readJson(req) as { profile?: unknown; ownerId?: unknown; persistLoginState?: unknown };
      if (body.profile !== "android" && body.profile !== "iphone") {
        send(res, 400, { error: "profile must be android or iphone" });
        return;
      }
      if (body.ownerId !== undefined && (typeof body.ownerId !== "string" || body.ownerId.length < 1 || body.ownerId.length > 128)) {
        send(res, 400, { error: "ownerId must be a non-empty string up to 128 characters" });
        return;
      }
      if (body.persistLoginState !== undefined && typeof body.persistLoginState !== "boolean") {
        send(res, 400, { error: "persistLoginState must be a boolean" });
        return;
      }
      if (body.persistLoginState === true && typeof body.ownerId !== "string") {
        send(res, 400, { error: "ownerId is required when login state persistence is enabled" });
        return;
      }
      const session = await manager.create(body.profile as DeviceProfile, {
        ...(typeof body.ownerId === "string" ? { ownerId: body.ownerId } : {}),
        persistLoginState: body.persistLoginState === true
      });
      send(res, 201, { session, workerInstanceId });
    } catch (error) {
      send(res, 503, { error: error instanceof Error ? error.message : "session creation failed" });
    }
    return;
  }

  const sessionMatch = url.pathname.match(/^\/v1\/sessions\/([0-9a-f-]{36})$/i);
  if (req.method === "POST" && sessionMatch) {
    try {
      const body = await readJson(req) as { url?: unknown };
      if (typeof body.url !== "string") {
        send(res, 400, { error: "url must be a string" });
        return;
      }
      const event = await manager.navigate(sessionMatch[1]!, body.url);
      send(res, event.outcome === "success" ? 200 : 502, { event });
    } catch (error) {
      const message = error instanceof Error ? error.message : "navigation failed";
      send(res, message === "session not found" ? 404 : 400, { error: message });
    }
    return;
  }

  const historyMatch = url.pathname.match(/^\/v1\/sessions\/([0-9a-f-]{36})\/(back|forward)$/i);
  if (req.method === "POST" && historyMatch) {
    try {
      const event = await manager.traverseHistory(historyMatch[1]!, historyMatch[2] as "back" | "forward");
      send(res, event.outcome === "success" ? 200 : 409, { event });
    } catch (error) {
      const message = error instanceof Error ? error.message : "history navigation failed";
      send(res, message === "session not found" ? 404 : 400, { error: message });
    }
    return;
  }

  const tabsMatch = url.pathname.match(/^\/v1\/sessions\/([0-9a-f-]{36})\/tabs$/i);
  if (tabsMatch && req.method === "GET") {
    try { send(res, 200, { tabs: await manager.listTabs(tabsMatch[1]!) }); }
    catch (error) { send(res, error instanceof Error && error.message === "session not found" ? 404 : 400, { error: error instanceof Error ? error.message : "tab listing failed" }); }
    return;
  }
  if (tabsMatch && req.method === "POST") {
    try { send(res, 201, { tab: await manager.createTab(tabsMatch[1]!) }); }
    catch (error) { const message = error instanceof Error ? error.message : "tab creation failed"; send(res, message === "session not found" ? 404 : 409, { error: message }); }
    return;
  }
  const tabMatch = url.pathname.match(/^\/v1\/sessions\/([0-9a-f-]{36})\/tabs\/([0-9a-f-]{36})(?:\/(close|activate))?$/i);
  if (tabMatch && req.method === "POST") {
    try {
      const tabs = tabMatch[3] === "close" ? await manager.closeTab(tabMatch[1]!, tabMatch[2]!) : await manager.activateTab(tabMatch[1]!, tabMatch[2]!);
      send(res, 200, { tabs });
    } catch (error) { const message = error instanceof Error ? error.message : "tab operation failed"; send(res, message === "session not found" || message === "tab not found" ? 404 : 409, { error: message }); }
    return;
  }
  const snapshotMatch = url.pathname.match(/^\/v1\/sessions\/([0-9a-f-]{36})\/snapshot$/i);
  if (req.method === "GET" && snapshotMatch) {
    try {
      const rawLimit = Number(url.searchParams.get("max_chars") ?? 16_000);
      const snapshot = await manager.accessibilitySnapshot(snapshotMatch[1]!, rawLimit);
      send(res, 200, { snapshot });
    } catch (error) {
      const message = error instanceof Error ? error.message : "snapshot failed";
      send(res, message === "session not found" ? 404 : 500, { error: message });
    }
    return;
  }

  const screenshotMatch = url.pathname.match(/^\/v1\/sessions\/([0-9a-f-]{36})\/screenshot$/i);
  if (req.method === "GET" && screenshotMatch) {
    try {
      const screenshot = await manager.screenshot(screenshotMatch[1]!);
      sendImage(res, 200, screenshot);
    } catch (error) {
      const message = error instanceof Error ? error.message : "screenshot failed";
      send(res, message === "session not found" ? 404 : 500, { error: message });
    }
    return;
  }

  const actionMatch = url.pathname.match(/^\/v1\/sessions\/([0-9a-f-]{36})\/actions$/i);
  if (req.method === "POST" && actionMatch) {
    try {
      const body = await readJson(req);
      const event = await manager.executeAction(actionMatch[1]!, body);
      send(res, event.outcome === "success" ? 200 : 502, { event });
    } catch (error) {
      const message = error instanceof Error ? error.message : "action failed";
      const status = message === "session not found" ? 404 : 400;
      send(res, status, { error: message });
    }
    return;
  }

  const diagnosticsMatch = url.pathname.match(/^\/v1\/sessions\/([0-9a-f-]{36})\/diagnostics$/i);
  if (req.method === "GET" && diagnosticsMatch) {
    const rawLimit = Number(url.searchParams.get("limit") ?? 100);
    const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 300) : 100;
    const types = url.searchParams.getAll("type");
    const diagnostics = manager.listDiagnostics(diagnosticsMatch[1]!, { limit, types });
    send(res, diagnostics ? 200 : 404, diagnostics ? { diagnostics } : { error: "session not found" });
    return;
  }

  const artifactsMatch = url.pathname.match(/^\/v1\/sessions\/([0-9a-f-]{36})\/artifacts(?:\/([a-zA-Z0-9._-]+))?$/i);
  if (req.method === "DELETE" && artifactsMatch && !artifactsMatch[2]) {
    const deleted = await manager.deleteArtifacts(artifactsMatch[1]!);
    send(res, deleted ? 200 : 409, deleted ? { deleted: true } : { error: "artifacts cannot be deleted while the session is active" });
    return;
  }
  if (req.method === "GET" && artifactsMatch) {
    const sessionId = artifactsMatch[1]!;
    const artifactName = artifactsMatch[2];
    if (!artifactName) {
      const manifest = await manager.readArtifactManifest(sessionId);
      send(res, manifest ? 200 : 404, manifest ? { manifest } : { error: "trace artifacts not found" });
      return;
    }
    const artifact = await manager.readArtifact(sessionId, artifactName);
    if (!artifact) {
      send(res, 404, { error: "artifact not found" });
      return;
    }
    res.writeHead(200, {
      "content-type": artifact.contentType,
      "content-length": artifact.data.length,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      ...(artifactName.endsWith(".zip") ? { "content-disposition": 'attachment; filename="lixh-trace.zip"' } : {})
    });
    res.end(artifact.data);
    return;
  }

  const eventsMatch = url.pathname.match(/^\/v1\/sessions\/([0-9a-f-]{36})\/events$/i);
  if (req.method === "GET" && eventsMatch) {
    const events = manager.listEvents(eventsMatch[1]!);
    send(res, events ? 200 : 404, events ? { events } : { error: "session not found" });
    return;
  }

  const completeMatch = url.pathname.match(/^\/v1\/sessions\/([0-9a-f-]{36})\/complete$/i);
  if (req.method === "POST" && completeMatch) {
    try {
      const result = await manager.completeTask(completeMatch[1]!);
      send(res, result.closed ? 200 : 404, result);
    } catch (error) {
      send(res, 500, { error: error instanceof Error ? error.message : "task completion failed" });
    }
    return;
  }

  const closeMatch = url.pathname.match(/^\/v1\/sessions\/([0-9a-f-]{36})\/close$/i);
  if (req.method === "POST" && closeMatch) {
    const result = await manager.close(closeMatch[1]!);
    send(res, result.closed ? 200 : 404, result);
    return;
  }

  send(res, 404, { error: "not found" });
});

server.listen(port, host, () => {
  process.stdout.write(`Lixh Browser Playwright worker listening on ${host}:${port}\\n`);
});

async function closeHttpServer(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeIdleConnections();
  });
}

async function shutdown(): Promise<void> {
  clearInterval(artifactCleanupInterval);
  await closeHttpServer();
  await manager.shutdown();
}

function handleShutdown(signal: "SIGINT" | "SIGTERM"): void {
  void shutdown().then(
    () => process.exit(0),
    error => {
      process.stderr.write(`Lixh Browser Worker shutdown failed after ${signal}: ${error instanceof Error ? error.message : "unknown error"}\\n`);
      process.exit(1);
    }
  );
}

process.once("SIGINT", () => handleShutdown("SIGINT"));
process.once("SIGTERM", () => handleShutdown("SIGTERM"));
