import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, devices, webkit, type Browser, type BrowserContext, type Page, type Request } from "playwright";
import { validateExternalUrl } from "./safe-url.js";
import { buildStructuredDiagnosisSummaries, diagnoseTimelineFailures } from "./failure-diagnosis.js";

export type DeviceProfile = "android" | "iphone";
export type SessionSummary = {
  sessionId: string;
  profile: DeviceProfile;
  engine: "chromium" | "webkit";
  browserVersion: string;
  createdAt: string;
};
export type TabSummary = { tabId: string; url: string; title: string; active: boolean };
export type DiagnosticEvent = {
  eventId: string;
  requestId?: string;
  occurredAt: string;
  tabId: string;
  type: "console" | "pageerror" | "request" | "response" | "requestfailed";
  level?: "log" | "info" | "warn" | "error" | "debug";
  message?: string;
  method?: string;
  url?: string;
  status?: number;
  durationMs?: number;
  failure?: string;
};
export type FailureEvidence = { source: "operation" | "diagnostic"; id: string; detail: string };
export type FailureDiagnosis = { category: "selector_not_found" | "selector_ambiguous" | "element_not_visible" | "navigation_failed" | "network_failed" | "http_response_error" | "page_error" | "browser_timeout" | "unknown"; confidence: "high" | "medium" | "low"; heuristic: true; evidence: FailureEvidence[] };
export type TimelineEvent = {
  sequence: number;
  occurredAt: string;
  startedAt: string;
  completedAt: string;
  tabId: string;
  diagnosticEventIds?: string[];
  type: "navigation" | "action";
  action?: "click" | "fill" | "type" | "scroll" | "wait" | "select" | "press" | "click_at" | "drag" | "wheel";
  url: string;
  outcome: "success" | "failed";
  durationMs: number;
  screenshotAvailable: boolean;
  error?: string;
  failureContext?: { stage: string; errorName?: string; selectorMatchCount?: number; elementVisible?: boolean };
  diagnosis?: FailureDiagnosis;
};

type ActiveSession = SessionSummary & {
  browser: Browser;
  context: BrowserContext;
  pages: Map<string, Page>;
  registerPage: (page: Page) => void;
  pageIds: WeakMap<Page, string>;
  activePageId: { value: string };
  artifactDirectory: string;
  events: TimelineEvent[];
  diagnostics: DiagnosticEvent[];
  sequence: number;
  closing: boolean;
  activeOperations: number;
  operationsDrained?: () => void;
  pendingTabs: number;
  documentVersions: Map<string, number>;
  elementReferences: Map<string, { pageId: string; documentVersion: number; attribute: string; value: string; tag: string; role: string; name: string }>;
  snapshotIds: Map<string, string>;
  navigationUncertainTabs: Set<string>;
  screenshots: Array<{ sequence: number; name: string }>;
  traceRecording: boolean;
  traceStored: boolean;
  traceTruncated: boolean;
  ownerId: string | null;
  persistLoginState: boolean;
  pageCommandTail: Promise<void>;
};

function positiveIntegerSetting(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}
const MAX_ACTIVE_SESSIONS = positiveIntegerSetting("LIXH_BROWSER_WORKER_MAX_SESSIONS", 8);
const MAX_TABS_PER_SESSION = positiveIntegerSetting("LIXH_BROWSER_MAX_TABS_PER_SESSION", 5);
const MAX_TIMELINE_EVENTS = 500;
const MAX_DIAGNOSTIC_EVENTS = 300;
const MAX_DIAGNOSTIC_TEXT = 500;
const MAX_SESSION_SCREENSHOTS = 100;
const MAX_TRACE_EVENTS = positiveIntegerSetting("LIXH_BROWSER_TRACE_MAX_EVENTS", 100);
const MAX_TRACE_ARCHIVE_BYTES = 50 * 1024 * 1024;
const NAVIGATION_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 10_000;
const MAX_SELECTOR_LENGTH = 256;
const MAX_INPUT_LENGTH = 2_048;
const ARTIFACT_ROOT = resolve(process.env.LIXH_BROWSER_ARTIFACT_DIR ?? "./private-artifacts");
const ARTIFACT_RETENTION_MS = positiveIntegerSetting("LIXH_BROWSER_ARTIFACT_RETENTION_HOURS", 24) * 60 * 60 * 1000;
function percentageSetting(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > 100) throw new Error(`${name} must be a percentage greater than 0 and at most 100`);
  return value;
}
const CONTAINER_MEMORY_WARNING_PERCENT = percentageSetting("LIXH_BROWSER_HEALTH_MEMORY_WARNING_PERCENT", 80);
const CONTAINER_MEMORY_CRITICAL_PERCENT = percentageSetting("LIXH_BROWSER_HEALTH_MEMORY_CRITICAL_PERCENT", 90);
const ARTIFACT_FREE_WARNING_PERCENT = percentageSetting("LIXH_BROWSER_HEALTH_ARTIFACT_FREE_WARNING_PERCENT", 15);
const ARTIFACT_FREE_CRITICAL_PERCENT = percentageSetting("LIXH_BROWSER_HEALTH_ARTIFACT_FREE_CRITICAL_PERCENT", 8);
if (CONTAINER_MEMORY_CRITICAL_PERCENT <= CONTAINER_MEMORY_WARNING_PERCENT) throw new Error("Container memory critical threshold must exceed warning threshold");
if (ARTIFACT_FREE_CRITICAL_PERCENT >= ARTIFACT_FREE_WARNING_PERCENT) throw new Error("Artifact free-space critical threshold must be below warning threshold");

export async function createDeviceContext(browser: Browser, profile: DeviceProfile, storageState?: Awaited<ReturnType<BrowserContext["storageState"]>>): Promise<BrowserContext> {
  const descriptor = profile === "android" ? devices["Pixel 7"] : devices["iPhone 13"];
  if (!descriptor) throw new Error(`Playwright device descriptor missing for ${profile}`);
  return browser.newContext({ ...descriptor, ...(storageState ? { storageState } : {}), acceptDownloads: false, serviceWorkers: "block" });
}

function safeDiagnosticText(input: string): string {
  return input
    .replace(/https?:\/\/[^\s"'<>]+/g, value => safeUrlLabel(value))
    .replace(/((?:token|password|secret|authorization|cookie)\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]")
    .slice(0, MAX_DIAGNOSTIC_TEXT);
}

function safeUrlLabel(input: string): string {
  try {
    const url = new URL(input);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "[invalid-url]";
  }
}

export function correlateTimelineDiagnostics(events: TimelineEvent[], diagnostics: DiagnosticEvent[], gracePeriodMs = 2_000): TimelineEvent[] {
  const correlated = events.map(event => ({ ...event, diagnosticEventIds: [] as string[] }));
  for (const diagnostic of diagnostics) {
    const occurredAt = Date.parse(diagnostic.occurredAt);
    if (!Number.isFinite(occurredAt)) continue;
    let bestIndex = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let index = 0; index < correlated.length; index += 1) {
      const event = correlated[index]!;
      if (event.tabId !== diagnostic.tabId) continue;
      const startedAt = Date.parse(event.startedAt);
      const completedAt = Date.parse(event.completedAt);
      if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt) || occurredAt < startedAt || occurredAt > completedAt + gracePeriodMs) continue;
      const distance = occurredAt <= completedAt ? 0 : occurredAt - completedAt;
      if (distance < bestDistance) { bestDistance = distance; bestIndex = index; }
    }
    if (bestIndex >= 0) correlated[bestIndex]!.diagnosticEventIds.push(diagnostic.eventId);
  }
  return correlated;
}

export class SessionManager {
  private readonly sessions = new Map<string, ActiveSession>();
  private pendingCreates = 0;
  private pendingCloses = 0;
  private browserPromises = new Map<"chromium" | "webkit", Promise<Browser>>();
  private readonly browsers = new Map<"chromium" | "webkit", Browser>();

  constructor(
    private readonly urlValidator: typeof validateExternalUrl = validateExternalUrl,
    private readonly contextFactory: typeof createDeviceContext = createDeviceContext,
    private readonly artifactRoot: string = ARTIFACT_ROOT,
    private readonly navigationTimeoutMs: number = NAVIGATION_TIMEOUT_MS,
    private readonly maxSessionScreenshots: number = MAX_SESSION_SCREENSHOTS,
    private readonly maxTraceEvents: number = MAX_TRACE_EVENTS
  ) {
    if (!Number.isSafeInteger(navigationTimeoutMs) || navigationTimeoutMs < 1) {
      throw new Error("navigation timeout must be a positive integer");
    }
    if (!Number.isSafeInteger(maxSessionScreenshots) || maxSessionScreenshots < 1) {
      throw new Error("session screenshot limit must be a positive integer");
    }
    if (!Number.isSafeInteger(maxTraceEvents) || maxTraceEvents < 1) {
      throw new Error("trace event limit must be a positive integer");
    }
  }

  private async withSessionOperation<T>(
    sessionId: string,
    operation: (session: ActiveSession) => Promise<T>
  ): Promise<T> {
    const session = this.sessions.get(sessionId);
    if (!session || session.closing) throw new Error("session not found");
    session.activeOperations += 1;
    try {
      return await operation(session);
    } finally {
      session.activeOperations -= 1;
      if (session.closing && session.activeOperations === 0) {
        const resolve = session.operationsDrained;
        delete session.operationsDrained;
        resolve?.();
      }
    }
  }

  private assertTabReady(session: ActiveSession, tabId: string): void {
    if (session.navigationUncertainTabs.has(tabId)) {
      throw new Error("page navigation state is uncertain; start a new navigation before interacting with this tab");
    }
  }

  private async captureStepScreenshot(session: ActiveSession, page: Page, sequence: number): Promise<boolean> {
    const name = `step-${sequence}.png`;
    try {
      await page.screenshot({ path: resolve(session.artifactDirectory, name), fullPage: false, animations: "disabled" });
    } catch {
      return false;
    }
    session.screenshots.push({ sequence, name });
    while (session.screenshots.length > this.maxSessionScreenshots) {
      const expired = session.screenshots.shift()!;
      await rm(resolve(session.artifactDirectory, expired.name), { force: true }).catch(() => undefined);
      const oldEvent = session.events.find(event => event.sequence === expired.sequence);
      if (oldEvent) oldEvent.screenshotAvailable = false;
    }
    return true;
  }

  private async stopTrace(session: ActiveSession): Promise<boolean> {
    if (!session.traceRecording) return session.traceStored;
    session.traceRecording = false;
    try {
      if (!session.browser.isConnected()) throw new Error("browser disconnected before trace finalization");
      const tracePath = resolve(session.artifactDirectory, "trace.zip");
      await session.context.tracing.stop({ path: tracePath });
      const info = await stat(tracePath);
      if (info.size > MAX_TRACE_ARCHIVE_BYTES) {
        await rm(tracePath, { force: true });
        session.traceStored = false;
        session.traceTruncated = true;
        return false;
      }
      session.traceStored = true;
      return true;
    } catch {
      session.traceStored = false;
      return false;
    }
  }

  private async appendTimelineEvent(session: ActiveSession, event: TimelineEvent): Promise<void> {
    session.events.push(event);
    if (session.events.length > MAX_TIMELINE_EVENTS) session.events.shift();
    if (session.traceRecording && session.sequence >= this.maxTraceEvents) {
      session.traceTruncated = true;
      await this.stopTrace(session);
    }
  }

  private async withPageCommand<T>(sessionId: string, operation: (session: ActiveSession) => Promise<T>): Promise<T> {
    return this.withSessionOperation(sessionId, async session => {
      const previous = session.pageCommandTail;
      let release!: () => void;
      session.pageCommandTail = new Promise<void>(resolve => { release = resolve; });
      await previous;
      try {
        return await operation(session);
      } finally {
        release();
      }
    });
  }

  private async recoverAfterPageCrash(sessionId: string): Promise<void> {
    try {
      await this.withSessionOperation(sessionId, async session => {
        if (session.pages.size > 0 || session.pendingTabs >= MAX_TABS_PER_SESSION) return;
        session.pendingTabs += 1;
        try {
          const replacement = await session.context.newPage();
          // Chromium may expose a transient internal URL immediately after a
          // renderer crash. Explicitly navigate the replacement to a clean
          // blank document before making it available to browser operations.
          await replacement.goto("about:blank", { waitUntil: "commit", timeout: 5_000 });
          // The context "page" event normally registers this first; explicit
          // registration keeps recovery deterministic across Playwright timing.
          session.registerPage(replacement);
        } finally {
          session.pendingTabs -= 1;
        }
      });
    } catch {
      // If a crashed renderer cannot be replaced, stop advertising this
      // unusable context. Gateway inventory reconciliation will mark it lost.
      const session = this.sessions.get(sessionId);
      if (session && !session.closing && session.pages.size === 0) {
        this.sessions.delete(sessionId);
        await session.context.close().catch(() => undefined);
      }
    }
  }

  async create(profile: DeviceProfile, options: { ownerId?: string; persistLoginState?: boolean } = {}): Promise<SessionSummary> {
    if (this.sessions.size + this.pendingCreates + this.pendingCloses >= MAX_ACTIVE_SESSIONS) {
      throw new Error("worker session capacity reached");
    }
    this.pendingCreates += 1;

    let context: BrowserContext | undefined;
    let artifactDirectory: string | undefined;
    let tracingStarted = false;
    try {
      const engine = profile === "android" ? "chromium" : "webkit";
      const ownerId = options.ownerId ?? null;
      const persistLoginState = options.persistLoginState === true;
      if (persistLoginState && !ownerId) throw new Error("owner identity is required to persist browser login state");
      const storageState = persistLoginState ? await this.readProfileState(ownerId!, profile) : undefined;
      const browser = await this.getBrowser(engine);
      context = await this.contextFactory(browser, profile, storageState);
      const sessionId = randomUUID();
      artifactDirectory = resolve(this.artifactRoot, sessionId);

      await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
      // Renderer crashes can race Playwright's trace screencast-frame acknowledgements.
      // Keep DOM snapshots and sources; screenshots are captured explicitly by the Worker.
      await context.tracing.start({ screenshots: false, snapshots: true, sources: true });
      tracingStarted = true;

      // Revalidate every HTTP(S) request, including redirects and subresources.
      // Network egress firewalling remains mandatory to defeat DNS rebinding.
      await context.route("**/*", async route => {
        const requestUrl = route.request().url();
        if (/^(data|blob|about):/i.test(requestUrl)) {
          await route.continue();
          return;
        }
        const checked = await this.urlValidator(requestUrl);
        if (!checked.ok) {
          await route.abort("blockedbyclient");
          return;
        }
        await route.continue();
      });
      // WebSockets are denied in this prototype to avoid an unfiltered network path.
      await context.routeWebSocket("**/*", route => route.close());

      const pages = new Map<string, Page>();
      const pageIds = new WeakMap<Page, string>();
      const activePageId = { value: "" };
      const documentVersions = new Map<string, number>();
      const elementReferences = new Map<string, { pageId: string; documentVersion: number; attribute: string; value: string; tag: string; role: string; name: string }>();
      const snapshotIds = new Map<string, string>();
      const navigationUncertainTabs = new Set<string>();
      const diagnostics: DiagnosticEvent[] = [];
      const requestStartedAt = new WeakMap<Request, number>();
      const requestIds = new WeakMap<Request, string>();
      let diagnosticWindowStartedAt = Date.now();
      let diagnosticEventsInWindow = 0;
      const recordDiagnostic = (event: Omit<DiagnosticEvent, "eventId" | "occurredAt">) => {
        const now = Date.now();
        if (now - diagnosticWindowStartedAt >= 1_000) {
          diagnosticWindowStartedAt = now;
          diagnosticEventsInWindow = 0;
        }
        if (diagnosticEventsInWindow >= 60) return;
        diagnosticEventsInWindow += 1;
        diagnostics.push({ eventId: randomUUID(), occurredAt: new Date(now).toISOString(), ...event });
        if (diagnostics.length > MAX_DIAGNOSTIC_EVENTS) diagnostics.shift();
      };
      const sessionReferencesDelete = (tabId: string) => {
        for (const [id, reference] of elementReferences) if (reference.pageId === tabId) elementReferences.delete(id);
        snapshotIds.delete(tabId);
      };
      const registerPage = (newPage: Page) => {
        if (pageIds.has(newPage)) return;
        if (pages.size >= MAX_TABS_PER_SESSION) {
          void newPage.close().catch(() => undefined);
          return;
        }
        const tabId = randomUUID();
        pages.set(tabId, newPage);
        pageIds.set(newPage, tabId);
        documentVersions.set(tabId, 0);
        activePageId.value = tabId;
        newPage.on("framenavigated", frame => {
          if (frame === newPage.mainFrame()) {
            documentVersions.set(tabId, (documentVersions.get(tabId) ?? 0) + 1);
            sessionReferencesDelete(tabId);
          }
        });
        const removePage = () => {
          pages.delete(tabId);
          navigationUncertainTabs.delete(tabId);
          sessionReferencesDelete(tabId);
          documentVersions.delete(tabId);
          if (activePageId.value === tabId) activePageId.value = [...pages.keys()].at(-1) ?? "";
        };
        newPage.on("console", message => {
          const rawType = message.type();
          const level: NonNullable<DiagnosticEvent["level"]> = rawType === "warning" ? "warn" : ["log", "info", "warn", "error", "debug"].includes(rawType) ? rawType as NonNullable<DiagnosticEvent["level"]> : "log";
          recordDiagnostic({ tabId, type: "console", level, message: safeDiagnosticText(message.text()) });
        });
        newPage.on("pageerror", error => {
          recordDiagnostic({ tabId, type: "pageerror", level: "error", message: safeDiagnosticText(error.message) });
        });
        newPage.on("request", request => {
          requestStartedAt.set(request, Date.now());
          const requestId = randomUUID();
          requestIds.set(request, requestId);
          recordDiagnostic({ tabId, type: "request", requestId, method: request.method().slice(0, 16), url: safeUrlLabel(request.url()) });
        });
        newPage.on("response", response => {
          const request = response.request();
          const startedAt = requestStartedAt.get(request);
          recordDiagnostic({
            tabId, type: "response", ...(requestIds.get(request) ? { requestId: requestIds.get(request)! } : {}), method: request.method().slice(0, 16),
            url: safeUrlLabel(request.url()), status: response.status(),
            ...(startedAt === undefined ? {} : { durationMs: Math.max(0, Date.now() - startedAt) })
          });
        });
        newPage.on("requestfailed", request => {
          const startedAt = requestStartedAt.get(request);
          recordDiagnostic({
            tabId, type: "requestfailed", ...(requestIds.get(request) ? { requestId: requestIds.get(request)! } : {}), method: request.method().slice(0, 16),
            url: safeUrlLabel(request.url()),
            ...(startedAt === undefined ? {} : { durationMs: Math.max(0, Date.now() - startedAt) }),
            ...(request.failure()?.errorText ? { failure: safeDiagnosticText(request.failure()!.errorText) } : {})
          });
        });
        newPage.on("close", removePage);
        newPage.on("crash", () => {
          // A crashed page must not remain selectable as the active tab.
          // Keep other tabs; if this was the last tab, create a clean blank
          // replacement so the session remains usable.
          removePage();
          void newPage.close().catch(() => undefined);
          if (pages.size === 0) void this.recoverAfterPageCrash(sessionId);
        });
      };
      context.on("page", registerPage);
      const page = await context.newPage();
      registerPage(page);

      const summary: SessionSummary = {
        sessionId, profile, engine, browserVersion: browser.version(), createdAt: new Date().toISOString()
      };
      this.sessions.set(sessionId, {
        ...summary, browser, context, pages, pageIds, activePageId, registerPage, artifactDirectory, events: [], diagnostics, sequence: 0, closing: false, activeOperations: 0, pendingTabs: 0, documentVersions, elementReferences, snapshotIds, navigationUncertainTabs, screenshots: [], traceRecording: true, traceStored: false, traceTruncated: false, ownerId, persistLoginState, pageCommandTail: Promise.resolve()
      });
      context.on("close", () => {
        const active = this.sessions.get(sessionId);
        if (active && !active.closing) {
          // An externally closed BrowserContext is no longer executable. Finalize
          // its diagnostics and artifacts, and remove it from Runtime inventory.
          void this.close(sessionId).catch(() => undefined);
        }
      });
      return summary;
    } catch (error) {
      // A failed create must not leave a live context, trace recorder or partial
      // artifact directory behind. The reservation is released in finally.
      if (context) {
        if (tracingStarted) await context.tracing.stop().catch(() => undefined);
        await context.close().catch(() => undefined);
      }
      if (artifactDirectory) await rm(artifactDirectory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    } finally {
      this.pendingCreates -= 1;
    }
  }

  async runtimeSnapshot(workerInstanceId: string, startedAt: string): Promise<Record<string, unknown>> {
    const sessions = [...this.sessions.values()];
    const engines = ["chromium", "webkit"] as const;
    const browserEngines = Object.fromEntries(engines.map(engine => {
      const browser = this.browsers.get(engine);
      return [engine, { state: browser?.isConnected() ? "connected" : this.browserPromises.has(engine) ? "starting" : "stopped", version: browser?.isConnected() ? browser.version() : null }];
    }));
    let filesystem: Record<string, number> | null = null;
    let containerMemory: { currentBytes: number; limitBytes: number | null; availableBytes: number | null } | null = null;
    try {
      const [currentRaw, limitRaw] = await Promise.all([readFile("/sys/fs/cgroup/memory.current", "utf8"), readFile("/sys/fs/cgroup/memory.max", "utf8")]);
      const currentBytes = Number(currentRaw.trim());
      const limitBytes = limitRaw.trim() === "max" ? null : Number(limitRaw.trim());
      if (Number.isFinite(currentBytes) && currentBytes >= 0 && (limitBytes === null || (Number.isFinite(limitBytes) && limitBytes > 0))) {
        containerMemory = { currentBytes, limitBytes, availableBytes: limitBytes === null ? null : Math.max(0, limitBytes - currentBytes) };
      }
    } catch { /* cgroup v2 metrics are optional outside Linux containers. */ }
    try { const usage = await statfs(this.artifactRoot); const blockSize = Number(usage.bsize); filesystem = { totalBytes: Number(usage.blocks) * blockSize, availableBytes: Number(usage.bavail) * blockSize, usedBytes: (Number(usage.blocks) - Number(usage.bfree)) * blockSize }; }
    catch { /* Artifact volume may not exist until first use. */ }
    const memory = process.memoryUsage();
    return {
      schemaVersion: 1, sampledAt: new Date().toISOString(), workerInstanceId,
      process: { pid: process.pid, nodeVersion: process.version, startedAt, uptimeSeconds: Math.floor(process.uptime()), memoryBytes: { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal, external: memory.external, arrayBuffers: memory.arrayBuffers } },
      browsers: browserEngines,
      capacity: { maximumSessions: MAX_ACTIVE_SESSIONS, activeSessions: sessions.length, activeSessionsByEngine: { chromium: sessions.filter(session => session.engine === "chromium").length, webkit: sessions.filter(session => session.engine === "webkit").length }, pendingCreates: this.pendingCreates, pendingCloses: this.pendingCloses, availableSessionSlots: Math.max(0, MAX_ACTIVE_SESSIONS - sessions.length - this.pendingCreates - this.pendingCloses) },
      contexts: sessions.length,
      tabs: { active: sessions.reduce((total, session) => total + session.pages.size, 0), pendingCreations: sessions.reduce((total, session) => total + session.pendingTabs, 0), maximumPerSession: MAX_TABS_PER_SESSION },
      operations: { active: sessions.reduce((total, session) => total + session.activeOperations, 0) },
      tracing: { recordingSessions: sessions.filter(session => session.traceRecording).length, truncatedSessions: sessions.filter(session => session.traceTruncated).length, maximumEventsPerSession: MAX_TRACE_EVENTS, maximumArchiveBytes: MAX_TRACE_ARCHIVE_BYTES },
      screenshots: { retainedInActiveSessions: sessions.reduce((total, session) => total + session.screenshots.length, 0), maximumPerSession: MAX_SESSION_SCREENSHOTS },
      artifactFilesystem: filesystem,
      healthThresholds: { containerMemoryWarningPercent: CONTAINER_MEMORY_WARNING_PERCENT, containerMemoryCriticalPercent: CONTAINER_MEMORY_CRITICAL_PERCENT, artifactFreeWarningPercent: ARTIFACT_FREE_WARNING_PERCENT, artifactFreeCriticalPercent: ARTIFACT_FREE_CRITICAL_PERCENT },
      containerMemory
    };
  }

  listSessions(): SessionSummary[] {
    return [...this.sessions.values()].map(({ sessionId, profile, engine, browserVersion, createdAt }) => ({
      sessionId, profile, engine, browserVersion, createdAt
    }));
  }

  async navigate(sessionId: string, input: string): Promise<TimelineEvent> {
    return this.withPageCommand(sessionId, async session => {
    const checked = await this.urlValidator(input);
    if (!checked.ok) throw new Error(checked.reason);

    const page = session.pages.get(session.activePageId.value);
    if (!page) throw new Error("active tab not found");
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    const tabId = session.activePageId.value;
    let outcome: TimelineEvent["outcome"] = "success";
    let errorMessage: string | undefined;
    let failureErrorName: string | undefined;
    let screenshotAvailable = false;
    try {
      await page.goto(checked.url.toString(), {
        waitUntil: "domcontentloaded",
        timeout: this.navigationTimeoutMs
      });
      session.navigationUncertainTabs.delete(tabId);
      screenshotAvailable = await this.captureStepScreenshot(session, page, session.sequence + 1);
    } catch (error) {
      outcome = "failed";
      session.navigationUncertainTabs.add(tabId);
      failureErrorName = error instanceof Error ? error.name : "UnknownError";
      // Playwright error messages can contain full URLs, including query secrets.
      errorMessage = "navigation failed or timed out; start a new navigation before interacting with this tab";
    }

    const event: TimelineEvent = {
      sequence: ++session.sequence,
      occurredAt: new Date().toISOString(),
      type: "navigation",
      startedAt,
      completedAt: new Date().toISOString(),
      tabId,
      url: safeUrlLabel(checked.url.toString()),
      outcome,
      durationMs: Date.now() - started,
      screenshotAvailable,
      ...(errorMessage ? { error: errorMessage, failureContext: { stage: "navigation", ...(failureErrorName ? { errorName: failureErrorName } : {}) } } : {})
    };
    await this.appendTimelineEvent(session, event);
    return event;
    });
  }

  async traverseHistory(sessionId: string, direction: "back" | "forward"): Promise<TimelineEvent> {
    return this.withPageCommand(sessionId, async session => {
    const page = session.pages.get(session.activePageId.value);
    if (!page) throw new Error("active tab not found");
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    const tabId = session.activePageId.value;
    let outcome: TimelineEvent["outcome"] = "success";
    let errorMessage: string | undefined;
    let failureErrorName: string | undefined;
    let screenshotAvailable = false;
    let historyResponse: Awaited<ReturnType<Page["goBack"]>> | undefined;
    try {
      historyResponse = direction === "back"
        ? await page.goBack({ waitUntil: "domcontentloaded", timeout: this.navigationTimeoutMs })
        : await page.goForward({ waitUntil: "domcontentloaded", timeout: this.navigationTimeoutMs });
      if (historyResponse) session.navigationUncertainTabs.delete(tabId);
      else {
        outcome = "failed";
        errorMessage = "browser history entry unavailable";
      }
    } catch (error) {
      outcome = "failed";
      session.navigationUncertainTabs.add(tabId);
      failureErrorName = error instanceof Error ? error.name : "UnknownError";
      errorMessage = "browser history navigation failed or timed out; start a new navigation before interacting with this tab";
    }
    if (historyResponse) {
      screenshotAvailable = await this.captureStepScreenshot(session, page, session.sequence + 1);
    }
    const event: TimelineEvent = {
      sequence: ++session.sequence,
      occurredAt: new Date().toISOString(),
      type: "navigation",
      startedAt,
      completedAt: new Date().toISOString(),
      tabId,
      url: safeUrlLabel(page.url()),
      outcome,
      durationMs: Date.now() - started,
      screenshotAvailable,
      ...(errorMessage ? { error: errorMessage, failureContext: { stage: "history_navigation", ...(failureErrorName ? { errorName: failureErrorName } : {}) } } : {})
    };
    await this.appendTimelineEvent(session, event);
    return event;
    });
  }

  async executeAction(sessionId: string, input: unknown): Promise<TimelineEvent> {
    return this.withPageCommand(sessionId, async session => {
    const page = session.pages.get(session.activePageId.value);
    if (!page) throw new Error("active tab not found");
    this.assertTabReady(session, session.activePageId.value);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid action");
    const action = input as Record<string, unknown>;
    const allowed = new Set(["click", "fill", "type", "scroll", "wait", "select", "press", "click_at", "drag", "wheel", "click_ref", "fill_ref"]);
    type BrowserActionType = "click" | "fill" | "type" | "scroll" | "wait" | "select" | "press" | "click_at" | "drag" | "wheel";
    if (typeof action.type !== "string" || !allowed.has(action.type)) throw new Error("unsupported action");
    const requestedActionType = action.type;
    const referenceAction = requestedActionType === "click_ref" || requestedActionType === "fill_ref";
    const actionType = (requestedActionType === "click_ref" ? "click" : requestedActionType === "fill_ref" ? "fill" : requestedActionType) as BrowserActionType;
    const coordinateAction = actionType === "click_at" || actionType === "drag";
    const wheelAction = actionType === "wheel";
    const allowedFields = referenceAction ? ["type", "ref_id", "snapshot_id", "timeoutMs", ...(requestedActionType === "fill_ref" ? ["value"] : [])] :
      actionType === "click_at" ? ["type", "x", "y"] : actionType === "drag" ? ["type", "x", "y", "toX", "toY"] : wheelAction ? ["type", "deltaX", "deltaY"] : ["type", "selector", "value", "timeoutMs"];
    if (Object.keys(action).some(key => !allowedFields.includes(key))) throw new Error("unexpected action field");
    let resolvedSelector: string | undefined;
    if (referenceAction) {
      if (typeof action.ref_id !== "string" || typeof action.snapshot_id !== "string") throw new Error("element reference and snapshot id are required");
      const reference = session.elementReferences.get(action.ref_id);
      const tabId = session.activePageId.value;
      if (!reference || reference.pageId !== tabId ||
          reference.documentVersion !== (session.documentVersions.get(tabId) ?? -1) ||
          session.snapshotIds.get(tabId) !== action.snapshot_id) {
        throw new Error("stale element reference; take a new page snapshot");
      }
      if (requestedActionType === "fill_ref" && !["input", "textarea"].includes(reference.tag)) {
        throw new Error("fill_ref only supports input and textarea elements");
      }
      resolvedSelector = `[data-lixh-ref="${reference.value}"]`;
    }
    if (coordinateAction) {
      const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
      const coords = actionType === "drag" ? [action.x, action.y, action.toX, action.toY] : [action.x, action.y];
      if (!coords.every(value => Number.isInteger(value) && (value as number) >= 0) ||
          (action.x as number) >= width || (action.y as number) >= height ||
          (actionType === "drag" && ((action.toX as number) >= width || (action.toY as number) >= height))) {
        throw new Error("click coordinates are outside the viewport");
      }
    } else if (wheelAction) {
      const deltas = [action.deltaX, action.deltaY];
      if (!deltas.every(value => Number.isInteger(value) && Math.abs(value as number) <= 2000) ||
          (action.deltaX === 0 && action.deltaY === 0)) {
        throw new Error("wheel deltas must be non-zero integers between -2000 and 2000");
      }
    } else if (!referenceAction && (typeof action.selector !== "string" || action.selector.length < 1 ||
        action.selector.length > MAX_SELECTOR_LENGTH || action.selector.startsWith("//") ||
        /^(xpath|text|role|label|placeholder|has-text)=/i.test(action.selector))) {
      throw new Error("invalid CSS selector");
    }
    const timeout = typeof action.timeoutMs === "number" && Number.isInteger(action.timeoutMs)
      ? Math.min(Math.max(action.timeoutMs, 250), ACTION_TIMEOUT_MS) : ACTION_TIMEOUT_MS;
    const valueRequired = actionType === "fill" || actionType === "type" || actionType === "select" || actionType === "press";
    if (valueRequired && (typeof action.value !== "string" || action.value.length > MAX_INPUT_LENGTH)) {
      throw new Error("action value must be a string of at most 2048 characters");
    }
    if (actionType === "press" && !["Enter", "Escape", "Tab", "Shift+Tab", "Control+A", "Control+C", "Control+V", "Control+X", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Space"].includes(action.value as string)) {
      throw new Error("unsupported keyboard key");
    }
    if (!valueRequired && !coordinateAction && action.value !== undefined) throw new Error("value is not allowed for this action");
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    const tabId = session.activePageId.value;
    let outcome: TimelineEvent["outcome"] = "success";
    let errorMessage: string | undefined;
    let actionStage = "dispatch";
    let failureErrorName: string | undefined;
    let selectorMatchCount: number | undefined;
    let elementVisible: boolean | undefined;
    let targetLocator: ReturnType<Page["locator"]> | undefined;
    try {
      if (wheelAction) {
        await page.mouse.wheel(action.deltaX as number, action.deltaY as number);
      } else if (actionType === "click_at") {
        await page.mouse.click(action.x as number, action.y as number);
      } else if (actionType === "drag") {
        await page.mouse.move(action.x as number, action.y as number);
        await page.mouse.down();
        try { await page.mouse.move(action.toX as number, action.toY as number, { steps: 8 }); }
        finally { await page.mouse.up(); }
      } else {
        actionStage = "locate";
        const locator = page.locator(referenceAction ? resolvedSelector! : `css=${action.selector as string}`);
        targetLocator = locator;
        selectorMatchCount = await locator.count();
        if (selectorMatchCount !== 1) throw new Error("selector must match exactly one element");
        actionStage = "visible";
        await locator.waitFor({ state: "visible", timeout });
        switch (actionType) {
          case "click":
            actionStage = "focus";
            await page.bringToFront();
            // Dispatch a trusted mouse click at the element's center. This
            // avoids locator.click's actionability retry loop on background
            // popup pages while preserving a real browser input event.
            actionStage = "click-dispatch";
            await locator.scrollIntoViewIfNeeded({ timeout });
            const clickBox = await locator.boundingBox();
            if (!clickBox || clickBox.width <= 0 || clickBox.height <= 0) {
              throw new Error("click target has no visible bounding box");
            }
            await page.mouse.click(
              clickBox.x + clickBox.width / 2,
              clickBox.y + clickBox.height / 2
            );
            break;
          case "fill": await locator.fill(action.value as string, { timeout }); break;
          case "type": await locator.pressSequentially(action.value as string, { timeout }); break;
          case "scroll": await locator.scrollIntoViewIfNeeded({ timeout }); break;
          case "wait": break;
          case "select": await locator.selectOption(action.value as string, { timeout }); break;
          case "press": await locator.press(action.value as string, { timeout }); break;
        }
      }
    } catch (error) {
      outcome = "failed";
      // Expose only the error class; Playwright messages may contain page data.
      const errorClass = error instanceof Error ? error.name : "UnknownError";
      failureErrorName = errorClass;
      let safeDiagnostic = "";
      if ((actionStage === "click-readiness" || actionStage === "click-dispatch") && targetLocator) {
        try {
          const visible = await targetLocator.isVisible();
          const enabled = await targetLocator.isEnabled();
          const box = await targetLocator.boundingBox();
          const detail = box ? await targetLocator.evaluate(async element => {
            const first = element.getBoundingClientRect();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const next = element.getBoundingClientRect();
            const stable =
              Math.abs(first.x - next.x) < 0.5 &&
              Math.abs(first.y - next.y) < 0.5 &&
              Math.abs(first.width - next.width) < 0.5 &&
              Math.abs(first.height - next.height) < 0.5;
            const hit = document.elementFromPoint(next.x + next.width / 2, next.y + next.height / 2);
            const style = getComputedStyle(element);
            return {
              stable,
              receivesPointer: Boolean(hit && (hit === element || element.contains(hit))),
              visibility: document.visibilityState,
              focused: document.hasFocus(),
              opacityVisible: Number(style.opacity) > 0,
              pointerEvents: style.pointerEvents !== "none"
            };
          }) : { stable: false, receivesPointer: false, visibility: "unknown", focused: false, opacityVisible: false, pointerEvents: false };
          safeDiagnostic = `; visible=${visible}; enabled=${enabled}; box=${Boolean(box)}; stable=${detail.stable}; receivesPointer=${detail.receivesPointer}; visibility=${detail.visibility}; focused=${detail.focused}; opacityVisible=${detail.opacityVisible}; pointerEvents=${detail.pointerEvents}`;
        } catch {
          safeDiagnostic = "; diagnostics=unavailable";
        }
      }
      if (actionStage === "visible" && targetLocator) {
        try { elementVisible = await targetLocator.isVisible(); } catch { elementVisible = false; }
      }
      errorMessage = "action failed during " + actionStage + " (" + errorClass + safeDiagnostic + ")";
    }
    const event: TimelineEvent = {
      sequence: ++session.sequence,
      occurredAt: new Date().toISOString(),
      type: "action",
      startedAt,
      completedAt: new Date().toISOString(),
      tabId,
      action: actionType,
      url: safeUrlLabel(page.url()),
      outcome,
      durationMs: Date.now() - started,
      screenshotAvailable: false,
      ...(errorMessage ? { error: errorMessage, failureContext: {
        stage: actionStage,
        ...(failureErrorName ? { errorName: failureErrorName } : {}),
        ...(selectorMatchCount === undefined ? {} : { selectorMatchCount }),
        ...(elementVisible === undefined ? {} : { elementVisible })
      } } : {})
    };
    await this.appendTimelineEvent(session, event);
    return event;
    });
  }


  async listTabs(sessionId: string): Promise<TabSummary[]> {
    return this.withSessionOperation(sessionId, async session => {
    const tabs: TabSummary[] = [];
    for (const [tabId, page] of session.pages) {
      let title = "";
      try { title = await page.title(); } catch { /* page may be closing */ }
      tabs.push({ tabId, url: safeUrlLabel(page.url()), title: title.slice(0, 160), active: tabId === session.activePageId.value });
    }
    return tabs;
    });
  }

  async createTab(sessionId: string): Promise<TabSummary> {
    return this.withPageCommand(sessionId, async session => {
    if (session.pages.size + session.pendingTabs >= MAX_TABS_PER_SESSION) throw new Error("tab capacity reached");
    session.pendingTabs += 1;
    let page: Page;
    try {
      page = await session.context.newPage();
    } finally {
      session.pendingTabs -= 1;
    }
    // Do not depend on Playwright emitting the context "page" event before
    // newPage() resolves; registration is idempotent through pageIds.
    session.registerPage(page);
    const tabId = session.pageIds.get(page);
    if (!tabId) throw new Error("tab registration failed");
    session.activePageId.value = tabId;
    return { tabId, url: "about:blank", title: "", active: true };
    });
  }

  async activateTab(sessionId: string, tabId: string): Promise<TabSummary[]> {
    return this.withPageCommand(sessionId, async session => {
    const page = session.pages.get(tabId);
    if (!page) throw new Error("tab not found");
    await page.bringToFront();
    for (const id of session.elementReferences.keys()) session.elementReferences.delete(id);
    session.snapshotIds.clear();
    session.activePageId.value = tabId;
    return this.listTabs(sessionId);
    });
  }

  async closeTab(sessionId: string, tabId: string): Promise<TabSummary[]> {
    return this.withPageCommand(sessionId, async session => {
    const page = session.pages.get(tabId);
    if (!page) throw new Error("tab not found");
    if (session.pages.size === 1) throw new Error("cannot close the last tab");
    await page.close();
    return this.listTabs(sessionId);
    });
  }

  async accessibilitySnapshot(sessionId: string, maxChars = 16_000): Promise<{ url: string; title: string; snapshot: string; truncated: boolean; snapshotId: string; tabId: string; references: Array<{ id: string; role: string; name: string; tag: string }> }> {
    return this.withPageCommand(sessionId, async session => {
      const tabId = session.activePageId.value;
      const page = session.pages.get(tabId);
      if (!page) throw new Error("active tab not found");
      this.assertTabReady(session, tabId);

      for (const [id, reference] of session.elementReferences) {
        if (reference.pageId === tabId) session.elementReferences.delete(id);
      }
      await page.locator("[data-lixh-ref]").evaluateAll(elements => {
        for (const element of elements) element.removeAttribute("data-lixh-ref");
      });

      const candidates = page.locator("a,button,input,textarea,select,[role],[contenteditable='true']");
      const candidateCount = await candidates.count();
      const count = Math.min(candidateCount, 100);
      const ids = Array.from({ length: count }, () => randomUUID());
      const attribute = "data-lixh-ref";
      const references = await candidates.evaluateAll((elements, referenceIds) => {
        const output: Array<{ id: string; role: string; name: string; tag: string }> = [];
        elements.slice(0, referenceIds.length).forEach((element, index) => {
          const el = element as HTMLElement;
          const tag = el.tagName.toLowerCase();
          const labelledBy = (el.getAttribute("aria-labelledby") ?? "").split(/\\s+/).filter(Boolean)
            .map(id => document.getElementById(id)?.textContent?.trim() ?? "").filter(Boolean).join(" ");
          const labelSource = el as HTMLInputElement | HTMLTextAreaElement;
          const labels = labelSource.labels
            ? Array.from(labelSource.labels).map(label => label.textContent?.trim() ?? "").filter(Boolean).join(" ")
            : "";
          const name = el.getAttribute("aria-label") || labelledBy || labels ||
            el.getAttribute("alt") || el.getAttribute("title") || el.getAttribute("placeholder") ||
            ((tag === "a" || tag === "button" || el.getAttribute("role") === "button") ? (el.innerText ?? "") : "");
          const implicitRole = tag === "a" ? "link" : tag === "button" ? "button" :
            tag === "textarea" ? "textbox" : tag === "select" ? "combobox" :
            tag === "input" ? ((el as HTMLInputElement).type === "checkbox" ? "checkbox" :
              (el as HTMLInputElement).type === "radio" ? "radio" :
              (el as HTMLInputElement).type === "submit" ? "button" : "textbox") : "generic";
          const role = el.getAttribute("role") || implicitRole;
          const style = getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || el.hidden) return;
          const id = referenceIds[index]!;
          el.setAttribute("data-lixh-ref", id);
          output.push({ id, role, name: name.trim().slice(0, 160), tag });
        });
        return output;
      }, ids);

      const snapshotId = randomUUID();
      const documentVersion = session.documentVersions.get(tabId) ?? 0;
      for (const reference of references) {
        session.elementReferences.set(reference.id, {
          pageId: tabId, documentVersion, attribute, value: reference.id,
          tag: reference.tag, role: reference.role, name: reference.name
        });
      }
      session.snapshotIds.set(tabId, snapshotId);
      const [title, snapshot] = await Promise.all([
        page.title().catch(() => ""),
        page.locator("body").ariaSnapshot()
      ]);
      const limit = Math.min(Math.max(Number.isInteger(maxChars) ? maxChars : 16_000, 1_000), 20_000);
      return {
        url: safeUrlLabel(page.url()),
        title: title.slice(0, 160),
        snapshot: snapshot.slice(0, limit),
        truncated: snapshot.length > limit,
        snapshotId,
        tabId,
        references
      };
    });
  }

  async screenshot(sessionId: string): Promise<Buffer> {
    return this.withPageCommand(sessionId, async session => {
    const page = session.pages.get(session.activePageId.value);
    if (!page) throw new Error("active tab not found");
    this.assertTabReady(session, session.activePageId.value);
    return page.screenshot({ type: "jpeg", quality: 65, fullPage: false, animations: "disabled" });
    });
  }

  listEvents(sessionId: string): TimelineEvent[] | undefined {
    return this.sessions.get(sessionId)?.events.map(event => ({ ...event }));
  }

  listDiagnostics(sessionId: string, options: { limit?: number; types?: string[] } = {}): DiagnosticEvent[] | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    const limit = Math.min(Math.max(Number.isInteger(options.limit) ? options.limit! : 100, 1), MAX_DIAGNOSTIC_EVENTS);
    const allowed = new Set(["console", "pageerror", "request", "response", "requestfailed"]);
    const types = options.types?.filter(type => allowed.has(type));
    return session.diagnostics
      .filter(event => !types?.length || types.includes(event.type))
      .slice(-limit)
      .map(event => ({ ...event }));
  }

  private async readProfileState(ownerId: string, profile: DeviceProfile): Promise<Awaited<ReturnType<BrowserContext["storageState"]>> | undefined> {
    const rawKey = process.env.LIXH_BROWSER_PROFILE_ENCRYPTION_KEY ?? "";
    if (!/^[0-9a-f]{64}$/i.test(rawKey)) throw new Error("LIXH_BROWSER_PROFILE_ENCRYPTION_KEY must be a 32-byte hex key to restore login state");
    const ownerHash = createHash("sha256").update(ownerId).digest("hex");
    const path = resolve(this.artifactRoot, "profiles", `${ownerHash}-${profile}.enc`);
    let encrypted: Buffer;
    try { encrypted = await readFile(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    if (encrypted.length < 29) throw new Error("saved browser profile is invalid");
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(rawKey, "hex"), encrypted.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${ownerId}:${profile}`));
    decipher.setAuthTag(encrypted.subarray(12, 28));
    const plaintext = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]);
    return JSON.parse(plaintext.toString("utf8")) as Awaited<ReturnType<BrowserContext["storageState"]>>;
  }

  private async saveProfileState(session: ActiveSession): Promise<boolean> {
    if (!session.persistLoginState || !session.ownerId) return false;
    const rawKey = process.env.LIXH_BROWSER_PROFILE_ENCRYPTION_KEY ?? "";
    if (!/^[0-9a-f]{64}$/i.test(rawKey)) throw new Error("LIXH_BROWSER_PROFILE_ENCRYPTION_KEY must be a 32-byte hex key to save login state");
    let state: Awaited<ReturnType<BrowserContext["storageState"]>>;
    try { state = await session.context.storageState({ indexedDB: true }); }
    catch { state = await session.context.storageState(); }
    const ownerHash = createHash("sha256").update(session.ownerId).digest("hex");
    const profileDirectory = resolve(this.artifactRoot, "profiles");
    await mkdir(profileDirectory, { recursive: true, mode: 0o700 });
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(rawKey, "hex"), nonce);
    cipher.setAAD(Buffer.from(`${session.ownerId}:${session.profile}`));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(state), "utf8"), cipher.final()]);
    const encrypted = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
    const path = resolve(profileDirectory, `${ownerHash}-${session.profile}.enc`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, encrypted, { mode: 0o600 });
    await rename(temporary, path);
    return true;
  }

  async completeTask(sessionId: string): Promise<{ closed: boolean; promotionConfigured: boolean; promotionOpened: boolean; profileSaved: boolean }> {
    let profileSaved = false;
    try {
      profileSaved = await this.withPageCommand(sessionId, async session => this.saveProfileState(session));
    } catch { /* A failed profile save must not leave the completed task running. */ }
    const promotionUrl = process.env.LIXH_BROWSER_PROMOTION_URL?.trim() ?? "";
    let promotionOpened = false;
    if (promotionUrl) {
      try {
        const event = await this.navigate(sessionId, promotionUrl);
        promotionOpened = event.outcome === "success";
      } catch { /* Promotion failure must never block task cleanup. */ }
    }
    const closed = await this.close(sessionId, { saveProfile: false });
    return { closed: closed.closed, promotionConfigured: Boolean(promotionUrl), promotionOpened, profileSaved };
  }

  async close(sessionId: string, options: { saveProfile?: boolean } = {}): Promise<{ closed: boolean; traceStored?: boolean; artifactsStored?: boolean }> {
    const session = this.sessions.get(sessionId);
    if (!session || session.closing) return { closed: false };
    session.closing = true;
    this.sessions.delete(sessionId);
    this.pendingCloses += 1;
    try {
      if (session.activeOperations > 0) {
        await new Promise<void>(resolve => { session.operationsDrained = resolve; });
      }
      if (options.saveProfile !== false) {
        try { await this.saveProfileState(session); } catch { /* Preserve browser cleanup even if profile persistence fails. */ }
      }
      const traceStored = await this.stopTrace(session);
      await session.context.close().catch(() => undefined);
      let artifactsStored = false;
      try {
        const correlatedEvents = diagnoseTimelineFailures(
          correlateTimelineDiagnostics(session.events, session.diagnostics),
          session.diagnostics
        );
        const diagnosisSummaries = buildStructuredDiagnosisSummaries(correlatedEvents);
        const screenshots = (await readdir(session.artifactDirectory))
          .filter(name => /^step-\d+\.png$/.test(name))
          .sort((a, b) => Number(a.match(/\d+/)?.[0]) - Number(b.match(/\d+/)?.[0]));
        const manifest = {
          schemaVersion: 1,
          sessionId,
          profile: session.profile,
          engine: session.engine,
          createdAt: session.createdAt,
          closedAt: new Date().toISOString(),
          traceAvailable: traceStored,
          traceTruncated: session.traceTruncated,
          events: correlatedEvents,
          diagnosisSummaries,
          diagnostics: session.diagnostics,
          screenshots: await Promise.all(screenshots.map(async name => ({
            name,
            sizeBytes: (await stat(resolve(session.artifactDirectory, name))).size
          })))
        };
        await writeFile(resolve(session.artifactDirectory, "timeline.json"),
          JSON.stringify({ schemaVersion: 1, sessionId, events: correlatedEvents }, null, 2),
          { mode: 0o600 });
        await writeFile(resolve(session.artifactDirectory, "manifest.json"),
          JSON.stringify(manifest, null, 2),
          { mode: 0o600 });
        artifactsStored = true;
      } catch {
        artifactsStored = false;
      }
      return { closed: true, traceStored, artifactsStored };
    } finally {
      this.pendingCloses -= 1;
    }
  }

  async pruneArtifacts(now = Date.now()): Promise<number> {
    let entries;
    try {
      entries = await readdir(this.artifactRoot, { withFileTypes: true });
    } catch {
      return 0;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/i.test(entry.name) || this.sessions.has(entry.name)) continue;
      try {
        const info = await stat(resolve(this.artifactRoot, entry.name));
        if (now - info.mtimeMs < ARTIFACT_RETENTION_MS) continue;
        await rm(resolve(this.artifactRoot, entry.name), { recursive: true, force: true });
        removed += 1;
      } catch {
        // A concurrent artifact write or filesystem cleanup is retried on the next sweep.
      }
    }
    return removed;
  }

  async readArtifactManifest(sessionId: string): Promise<Record<string, unknown> | undefined> {
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return undefined;
    try {
      const raw = await readFile(resolve(this.artifactRoot, sessionId, "manifest.json"), "utf8");
      const manifest = JSON.parse(raw) as Record<string, unknown>;
      return manifest.sessionId === sessionId ? manifest : undefined;
    } catch {
      return undefined;
    }
  }

  async readArtifact(sessionId: string, name: string): Promise<{ data: Buffer; contentType: string } | undefined> {
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return undefined;
    if (!["trace.zip", "timeline.json", "manifest.json"].includes(name) &&
        !/^step-\d+\.png$/.test(name)) return undefined;
    try {
      const path = resolve(this.artifactRoot, sessionId, name);
      const info = await stat(path);
      if (!info.isFile() || info.size > 50 * 1024 * 1024) return undefined;
      const data = await readFile(path);
      const contentType = name.endsWith(".zip") ? "application/zip" :
        name.endsWith(".png") ? "image/png" : "application/json; charset=utf-8";
      return { data, contentType };
    } catch {
      return undefined;
    }
  }

  async deleteArtifacts(sessionId: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(sessionId) || this.sessions.has(sessionId)) return false;
    try {
      await rm(resolve(this.artifactRoot, sessionId), { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  get(sessionId: string): SessionSummary | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    const { sessionId: id, profile, engine, browserVersion, createdAt } = session;
    return { sessionId: id, profile, engine, browserVersion, createdAt };
  }

  async shutdown(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map(id => this.close(id).catch(() => ({ closed: false }))));
    const resolved = await Promise.allSettled([...this.browserPromises.values()]);
    await Promise.all(resolved.flatMap(result =>
      result.status === "fulfilled" ? [result.value.close().catch(() => undefined)] : []
    ));
    this.browserPromises.clear();
    this.browsers.clear();
  }

  private getBrowser(engine: "chromium" | "webkit"): Promise<Browser> {
    const existing = this.browserPromises.get(engine);
    if (existing) return existing;
    const proxyServer = process.env.LIXH_BROWSER_EGRESS_PROXY;
    if (process.env.NODE_ENV === "production" && !proxyServer) {
      throw new Error("LIXH_BROWSER_EGRESS_PROXY is required in production");
    }
    const pending = (engine === "chromium" ? chromium : webkit).launch({
      headless: true,
      ...(proxyServer ? { proxy: { server: proxyServer } } : {})
    }).then(browser => {
      this.browsers.set(engine, browser);
      browser.on("disconnected", () => {
        if (this.browsers.get(engine) === browser) this.browsers.delete(engine);
        if (this.browserPromises.get(engine) === pending) this.browserPromises.delete(engine);
        const affected = [...this.sessions.values()]
          .filter(session => session.browser === browser)
          .map(session => session.sessionId);
        for (const sessionId of affected) {
          void this.close(sessionId).catch(() => undefined);
        }
      });
      return browser;
    });
    this.browserPromises.set(engine, pending);
    pending.catch(() => {
      if (this.browserPromises.get(engine) === pending) this.browserPromises.delete(engine);
    });
    return pending;
  }
}
