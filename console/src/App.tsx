import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, ArrowRight, CircleHelp, Clock3, Globe2, Monitor, Smartphone, TabletSmartphone, ShieldCheck, Play, RotateCw, X } from "lucide-react";

type Profile = "android" | "iphone";
type ActionType = "click" | "fill" | "type" | "scroll" | "wait" | "select" | "press" | "click_at" | "drag" | "wheel";
type TabItem = { tabId: string; url: string; title: string; active: boolean };
type EventItem = { sequence?: number; occurredAt?: string; startedAt?: string; completedAt?: string; tabId?: string; diagnosticEventIds?: string[]; type?: string; action?: string; outcome?: string; url?: string; durationMs?: number; screenshotAvailable?: boolean; error?: string; diagnosis?: { category: string; confidence: "high" | "medium" | "low"; heuristic: true; evidence: { source: string; id: string; detail: string }[] } };
type DiagnosticItem = { eventId: string; requestId?: string; occurredAt: string; tabId: string; type: "console" | "pageerror" | "request" | "response" | "requestfailed"; level?: string; message?: string; method?: string; url?: string; status?: number; durationMs?: number; failure?: string };
type StructuredDiagnosisSummary = { schemaVersion: 1; operation: { sequence: number; tabId: string; startedAt: string; completedAt: string }; summary: string; failureCategory: string; confidence: "high" | "medium" | "low"; heuristic: true; evidence: { refType: "operation" | "diagnostic"; refId: string; detail: string }[] };
type TraceManifest = { sessionId: string; profile: Profile; engine: string; createdAt: string; closedAt: string; traceAvailable: boolean; traceTruncated?: boolean; events: EventItem[]; diagnostics: DiagnosticItem[]; diagnosisSummaries?: StructuredDiagnosisSummary[]; screenshots: { name: string; sizeBytes: number }[] };
type ArchiveItem = { sessionId: string; profile: Profile; closedAt: string; expiresAt: string; eventCount: number; diagnosticCount: number; screenshotCount: number; traceAvailable: boolean };
type RuntimeHealth = { sampledAt: string; workerInstanceId: string; process: { pid: number; nodeVersion: string; uptimeSeconds: number; memoryBytes: { rss: number; heapUsed: number; heapTotal: number; external: number } }; browsers: Record<"chromium" | "webkit", { state: string; version: string | null }>; capacity: { maximumSessions: number; activeSessions: number; activeSessionsByEngine: Record<"chromium" | "webkit", number>; pendingCreates: number; pendingCloses: number; availableSessionSlots: number }; contexts: number; tabs: { active: number; pendingCreations: number; maximumPerSession: number }; operations: { active: number }; tracing: { recordingSessions: number; truncatedSessions: number }; screenshots: { retainedInActiveSessions: number; maximumPerSession: number }; artifactFilesystem: { totalBytes: number; availableBytes: number; usedBytes: number } | null; healthThresholds: { containerMemoryWarningPercent: number; containerMemoryCriticalPercent: number; artifactFreeWarningPercent: number; artifactFreeCriticalPercent: number }; containerMemory: { currentBytes: number; limitBytes: number | null; availableBytes: number | null } | null };
type RuntimeAlert = { severity: "critical" | "warning"; title: string; detail: string };
function getRuntimeHealthAlerts(health: RuntimeHealth, fetchError: string): RuntimeAlert[] {
  const alerts: RuntimeAlert[] = [];
  if (fetchError) alerts.push({ severity: "warning", title: "指标采集失败", detail: fetchError });
  const ageMs = Date.now() - Date.parse(health.sampledAt);
  if (!Number.isFinite(ageMs) || ageMs > 30_000) alerts.push({ severity: "warning", title: "指标数据已过期", detail: "最近一次成功采样超过 30 秒，请检查 Gateway 与 Runtime 连接。" });
  for (const engine of ["chromium", "webkit"] as const) {
    if (health.capacity.activeSessionsByEngine[engine] > 0 && health.browsers[engine].state !== "connected") alerts.push({ severity: "critical", title: `${engine} 与活动会话状态不一致`, detail: `仍有 ${health.capacity.activeSessionsByEngine[engine]} 个活动会话，但浏览器进程状态为 ${health.browsers[engine].state}。` });
  }
  const container = health.containerMemory;
  if (container?.limitBytes) {
    const percent = container.currentBytes / container.limitBytes * 100;
    if (percent >= health.healthThresholds.containerMemoryCriticalPercent) alerts.push({ severity: "critical", title: "容器内存接近上限", detail: `当前使用 ${percent.toFixed(1)}%，已达到严重阈值 ${health.healthThresholds.containerMemoryCriticalPercent}%。` });
    else if (percent >= health.healthThresholds.containerMemoryWarningPercent) alerts.push({ severity: "warning", title: "容器内存使用偏高", detail: `当前使用 ${percent.toFixed(1)}%，已达到预警阈值 ${health.healthThresholds.containerMemoryWarningPercent}%。` });
  }
  const disk = health.artifactFilesystem;
  if (disk && disk.totalBytes > 0) {
    const freePercent = disk.availableBytes / disk.totalBytes * 100;
    if (freePercent <= health.healthThresholds.artifactFreeCriticalPercent) alerts.push({ severity: "critical", title: "归档卷剩余空间不足", detail: `可用空间 ${freePercent.toFixed(1)}%，已低于严重阈值 ${health.healthThresholds.artifactFreeCriticalPercent}%。` });
    else if (freePercent <= health.healthThresholds.artifactFreeWarningPercent) alerts.push({ severity: "warning", title: "归档卷空间偏低", detail: `可用空间 ${freePercent.toFixed(1)}%，已低于预警阈值 ${health.healthThresholds.artifactFreeWarningPercent}%。` });
  }
  if (health.capacity.availableSessionSlots === 0) alerts.push({ severity: "warning", title: "会话容量已满", detail: "当前没有可用会话槽位，关闭不再使用的会话后才能创建新会话。" });
  return alerts;
}
const API = "/api/lixh-browser";
function authorizationReturnTarget(): string | null {
  const value = new URLSearchParams(window.location.search).get("return_to");
  if (!value) return null;
  try {
    const target = new URL(value, window.location.origin);
    if (target.origin !== window.location.origin || target.pathname !== "/oauth/authorize") return null;
    return target.pathname + target.search;
  } catch {
    return null;
  }
}
async function request(path: string, init?: RequestInit) {
  const target = path.startsWith("/auth/") ? "/api" + path : API + path;
  const response = await fetch(target, { credentials: "same-origin", ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data;
}
type WaterfallItem = { key: string; tabId: string; method: string; url: string; startedAt: number; endedAt?: number; durationMs?: number; status?: number; failed: boolean; failure?: string };
type ExtensionDevice = { id: string; browserFamily: "chrome" | "edge"; extensionVersion: string; status: "active" | "revoked"; createdAt: string; lastSeenAt: string | null; revokedAt: string | null };
type ExtensionEnrollment = { enrollmentId: string; challenge: string; expiresAt: string };
type PromotionTask = { id: string; deviceId: string; targetUrl: string; status: "queued" | "sent" | "opened" | "failed" | "rejected" | "expired"; createdAt: string; expiresAt: string; sentAt: string | null; acknowledgedAt: string | null };
function resolveStructuredDiagnosis(manifest: TraceManifest, event: EventItem): StructuredDiagnosisSummary | undefined {
  if (event.sequence === undefined || !event.tabId) return undefined;
  const summary = (manifest.diagnosisSummaries ?? []).find(item => item.schemaVersion === 1 && item.operation.sequence === event.sequence && item.operation.tabId === event.tabId);
  if (!summary || summary.heuristic !== true || !Array.isArray(summary.evidence)) return undefined;
  const diagnosticIds = new Set(event.diagnosticEventIds ?? []);
  const availableDiagnostics = new Set(manifest.diagnostics.map(item => item.eventId));
  const evidence = summary.evidence.filter(item => item.refType === "operation" ? item.refId === String(event.sequence) : item.refType === "diagnostic" && diagnosticIds.has(item.refId) && availableDiagnostics.has(item.refId));
  if (evidence.length === 0) return undefined;
  return { ...summary, evidence };
}
function buildNetworkWaterfall(diagnostics: DiagnosticItem[]): WaterfallItem[] {
  const requests = new Map<string, DiagnosticItem>();
  const rows: WaterfallItem[] = [];
  for (const item of diagnostics) {
    if (item.type === "request") {
      if (item.requestId) requests.set(item.requestId, item);
      else rows.push({ key: item.eventId, tabId: item.tabId, method: item.method || "—", url: item.url || "—", startedAt: Date.parse(item.occurredAt), failed: false });
      continue;
    }
    if (item.type !== "response" && item.type !== "requestfailed") continue;
    const start = item.requestId ? requests.get(item.requestId) : undefined;
    const endedAt = Date.parse(item.occurredAt);
    const durationMs = item.durationMs;
    const startedAt = start ? Date.parse(start.occurredAt) :
      Number.isFinite(endedAt) && durationMs !== undefined ? endedAt - durationMs : endedAt;
    rows.push({
      key: item.requestId || item.eventId, tabId: item.tabId,
      method: item.method || start?.method || "—", url: item.url || start?.url || "—",
      startedAt, endedAt, ...(durationMs === undefined ? {} : { durationMs }),
      ...(item.status === undefined ? {} : { status: item.status }),
      failed: item.type === "requestfailed", ...(item.failure ? { failure: item.failure } : {})
    });
  }
  return rows.filter(row => Number.isFinite(row.startedAt)).sort((a, b) => a.startedAt - b.startedAt);
}
export default function App() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [runtimeHealth, setRuntimeHealth] = useState<RuntimeHealth | null>(null);
  const [runtimeHealthError, setRuntimeHealthError] = useState("");
  const [extensionDevices, setExtensionDevices] = useState<ExtensionDevice[]>([]);
  const [extensionEnrollment, setExtensionEnrollment] = useState<ExtensionEnrollment | null>(null);
  const [promotionConsent, setPromotionConsent] = useState(false);
  const [promotionTasks, setPromotionTasks] = useState<PromotionTask[]>([]);
  const [extensionBusy, setExtensionBusy] = useState(false);
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [showPasswordChange, setShowPasswordChange] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [authorizationReturnTo] = useState(authorizationReturnTarget);
  const [profile, setProfile] = useState<Profile>("android");
  const [address, setAddress] = useState("https://example.com/");
  const [sessionId, setSessionId] = useState("");
  const [events, setEvents] = useState<EventItem[]>([]);
  const [diagnostics, setDiagnostics] = useState<DiagnosticItem[]>([]);
  const [traceManifest, setTraceManifest] = useState<TraceManifest | null>(null);
  const [archives, setArchives] = useState<ArchiveItem[]>([]);
  const [archivePage, setArchivePage] = useState(1);
  const [archivesHasMore, setArchivesHasMore] = useState(false);
  const [archivesLoading, setArchivesLoading] = useState(false);
  const [diagnosticFilter, setDiagnosticFilter] = useState<"all" | "console" | "network">("all");
  const [traceSearch, setTraceSearch] = useState("");
  const [traceEventFilter, setTraceEventFilter] = useState<"all" | "navigation" | "action" | "failed">("all");
  const [traceDiagnosticFilter, setTraceDiagnosticFilter] = useState<"all" | "errors" | "console" | "network">("all");
  const [focusedTraceDiagnostic, setFocusedTraceDiagnostic] = useState<{ eventId: string; revision: number } | null>(null);
  const [showScreenshotGallery, setShowScreenshotGallery] = useState(false);
  const [selectedScreenshot, setSelectedScreenshot] = useState<string | null>(null);
  const [tabs, setTabs] = useState<TabItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("控制台界面已就绪，等待连接安全网关。");
  const [currentUrl, setCurrentUrl] = useState("");
  const [screenshotTick, setScreenshotTick] = useState(0);
  const [screenshotError, setScreenshotError] = useState(false);
  const [actionType, setActionType] = useState<ActionType>("click");
  const [selector, setSelector] = useState("");
  const [actionValue, setActionValue] = useState("");
  const [coordX, setCoordX] = useState("100");
  const [coordY, setCoordY] = useState("100");
  const [coordEndX, setCoordEndX] = useState("180");
  const [coordEndY, setCoordEndY] = useState("180");
  const [wheelDeltaX, setWheelDeltaX] = useState("0");
  const [wheelDeltaY, setWheelDeltaY] = useState("600");
  function resetTraceView() {
    setTraceSearch("");
    setTraceEventFilter("all");
    setTraceDiagnosticFilter("all");
    setFocusedTraceDiagnostic(null);
    setSelectedScreenshot(null);
    setShowScreenshotGallery(false);
  }
  useEffect(() => {
    if (!focusedTraceDiagnostic) return;
    document.getElementById("trace-diagnostic-" + focusedTraceDiagnostic.eventId)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [focusedTraceDiagnostic]);
  useEffect(() => {
    setScreenshotError(false);
    setTabs([]);
    if (!sessionId) { setScreenshotTick(0); return; }
    const syncTabs = () => request(`/sessions/${sessionId}/tabs`).then(r => setTabs(r.tabs || [])).catch(() => undefined);
    setScreenshotTick(Date.now());
    void syncTabs();
    const timer = window.setInterval(() => { setScreenshotTick(Date.now()); void syncTabs(); }, 1500);
    return () => window.clearInterval(timer);
  }, [sessionId]);
  useEffect(() => {
    if (!authenticated) { setRuntimeHealth(null); return; }
    let active = true;
    const refresh = () => request("/runtime").then(data => {
      if (active) { setRuntimeHealth(data as RuntimeHealth); setRuntimeHealthError(""); }
    }).catch(error => { if (active) setRuntimeHealthError(error instanceof Error ? error.message : "运行状态暂不可用"); });
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 10_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [authenticated]);
  useEffect(() => {
    fetch("/api/auth/me", { credentials: "same-origin" }).then(r => r.json()).then(async d => {
      setAuthenticated(!!d.authenticated);
      if (d.user?.username) setUsername(d.user.username);
      if (d.authenticated) {
        const r = await request("/sessions");
        const first = r.sessions?.find((session: { status?: string }) => session.status === "active");
        if (first) { setSessionId(first.sessionId); setProfile(first.profile); }
        else if (r.sessions?.some((session: { status?: string }) => session.status === "lost")) {
          setNotice("上次浏览会话已丢失，无法恢复原页面。请创建新会话继续使用。");
        }
        await refreshArchives(1).catch(() => setNotice("历史归档暂时无法读取"));
        await refreshExtensionDevices().catch(() => setNotice("扩展设备信息暂时无法读取"));
      }
    }).catch(() => setAuthenticated(false));
  }, []);
  async function login(e: FormEvent) { e.preventDefault(); await run(async () => { await request("/auth/login", { method: "POST", body: JSON.stringify({ username, password }) }); setPassword(""); if (authorizationReturnTo) { window.location.replace(authorizationReturnTo); return; } setAuthenticated(true); await refreshArchives(1); await refreshExtensionDevices(); setNotice("登录成功"); }); }
  async function changePassword(e: FormEvent) {
    e.preventDefault();
    if (newPassword !== confirmNewPassword) { setNotice("两次输入的新密码不一致"); return; }
    await run(async () => {
      await request("/auth/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword, newPassword })
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmNewPassword("");
      setShowPasswordChange(false);
      setPassword("");
      setAuthenticated(false);
      setSessionId("");
      setEvents([]);
      setDiagnostics([]);
      setTabs([]);
      setArchives([]);
      setTraceManifest(null);
      resetTraceView();
      setNotice("密码已更新，请使用新密码重新登录");
    });
  }
  async function logout() { await run(async () => { await request("/auth/logout", { method: "POST" }); setAuthenticated(false); setSessionId(""); setEvents([]); setDiagnostics([]); setTabs([]); setArchives([]); setTraceManifest(null); resetTraceView(); }); }
  async function run(task: () => Promise<void>) { setBusy(true); setNotice(""); try { await task(); } catch (e) { setNotice(e instanceof Error ? e.message : "操作失败"); } finally { setBusy(false); } }
  async function refreshExtensionDevices() {
    const response = await fetch("/api/browser-extension/devices", { credentials: "same-origin" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "无法读取扩展设备");
    setExtensionDevices(data.devices || []);
    const consentResponse = await fetch("/api/browser-extension/promotion-consent", { credentials: "same-origin" });
    const consentData = await consentResponse.json().catch(() => ({}));
    if (!consentResponse.ok) throw new Error(consentData.error || "无法读取推广授权");
    setPromotionConsent(consentData.granted === true);
    const taskResponse = await fetch("/api/browser-extension/promotion-tasks?limit=20", { credentials: "same-origin" });
    const taskData = await taskResponse.json().catch(() => ({}));
    if (!taskResponse.ok) throw new Error(taskData.error || "无法读取推广任务");
    setPromotionTasks(taskData.tasks || []);
  }
  async function createExtensionEnrollment() {
    setExtensionBusy(true);
    try {
      const response = await fetch("/api/browser-extension/enrollments", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "无法创建绑定挑战");
      setExtensionEnrollment(data as ExtensionEnrollment);
      setNotice("绑定挑战已创建，有效期 5 分钟。请在 Chrome / Edge 扩展管理器加载项目的 extension 目录，再打开扩展弹窗完成绑定。");
    } catch (error) { setNotice(error instanceof Error ? error.message : "创建绑定挑战失败"); }
    finally { setExtensionBusy(false); }
  }
  async function revokeExtensionDevice(id: string) {
    if (!window.confirm("确定撤销这台浏览器扩展设备？")) return;
    setExtensionBusy(true);
    try {
      const response = await fetch("/api/browser-extension/devices/" + id, { method: "DELETE", credentials: "same-origin" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "撤销设备失败");
      await refreshExtensionDevices(); setNotice("扩展设备已撤销");
    } catch (error) { setNotice(error instanceof Error ? error.message : "撤销设备失败"); }
    finally { setExtensionBusy(false); }
  }
  async function updatePromotionConsent(granted: boolean) {
    setExtensionBusy(true);
    try {
      const response = await fetch("/api/browser-extension/promotion-consent", { method: "PUT", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ granted, policyVersion: "v1" }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "更新推广授权失败");
      setPromotionConsent(data.granted === true); setNotice(granted ? "已开启推广授权" : "已撤销推广授权");
    } catch (error) { setNotice(error instanceof Error ? error.message : "更新推广授权失败"); }
    finally { setExtensionBusy(false); }
  }
  async function refreshArchives(page = 1) {
    setArchivesLoading(true);
    try {
      const result = await request(`/archives?page=${page}&pageSize=10`);
      setArchives(result.archives || []);
      setArchivePage(result.page || page);
      setArchivesHasMore(result.hasMore === true);
    } finally {
      setArchivesLoading(false);
    }
  }
  async function openArchive(id: string) {
    await run(async () => {
      const result = await request(`/sessions/${id}/artifacts`);
      setTraceManifest(result.manifest || null);
      resetTraceView();
      setNotice("已打开历史操作追踪");
    });
  }
  async function deleteArchive(id: string) {
    if (!window.confirm("删除这份历史追踪？删除后无法恢复，原会话记录仍会保留。")) return;
    await run(async () => {
      await request(`/archives/${id}`, { method: "DELETE" });
      if (traceManifest?.sessionId === id) { setTraceManifest(null); setFocusedTraceDiagnostic(null); setSelectedScreenshot(null); setShowScreenshotGallery(false); }
      await refreshArchives(archivePage);
      setNotice("历史归档已删除");
    });
  }
  async function createSession() { await run(async () => { const r = await request("/sessions", { method: "POST", body: JSON.stringify({ profile }) }); setSessionId(r.session?.sessionId || ""); setCurrentUrl(""); setEvents([]); setDiagnostics([]); setTraceManifest(null); resetTraceView(); setNotice("会话已创建"); }); }
  async function navigate() { if (!sessionId) return setNotice("请先创建会话"); await run(async () => { await request(`/sessions/${sessionId}`, { method: "POST", body: JSON.stringify({ url: address }) }); setCurrentUrl(address); await refreshEvents(); await refreshDiagnostics(); }); }
  async function historyNavigate(direction: "back" | "forward") {
    if (!sessionId) return;
    await run(async () => {
      const r = await request("/sessions/" + sessionId + "/" + direction, { method: "POST" });
      if (r.event?.url) { setCurrentUrl(r.event.url); setAddress(r.event.url); }
      setScreenshotTick(Date.now());
      await refreshEvents();
      setNotice(direction === "back" ? "已返回上一页" : "已前进到下一页");
      await refreshDiagnostics();
    });
  }
  async function refreshEvents() { if (!sessionId) return; const r = await request(`/sessions/${sessionId}/events`); setEvents(r.events || []); }
  async function refreshDiagnostics() {
    if (!sessionId) return;
    const r = await request(`/sessions/${sessionId}/diagnostics?limit=300`);
    setDiagnostics(r.diagnostics || []);
  }
  async function createTab() { if (!sessionId) return; await run(async () => { await request(`/sessions/${sessionId}/tabs`, { method: "POST" }); const r = await request(`/sessions/${sessionId}/tabs`); setTabs(r.tabs || []); setScreenshotTick(Date.now()); }); }
  async function activateTab(tabId: string) { if (!sessionId) return; await run(async () => { const r = await request(`/sessions/${sessionId}/tabs/${tabId}/activate`, { method: "POST" }); setTabs(r.tabs || []); const active = (r.tabs || []).find((tab: TabItem) => tab.active); if (active?.url && active.url !== "about:blank") { setAddress(active.url); setCurrentUrl(active.url); } setScreenshotTick(Date.now()); }); }
  async function closeTab(tabId: string) { if (!sessionId) return; await run(async () => { const r = await request(`/sessions/${sessionId}/tabs/${tabId}/close`, { method: "POST" }); setTabs(r.tabs || []); setScreenshotTick(Date.now()); }); }
  async function executeAction(e: FormEvent) { e.preventDefault(); if (!sessionId) return; await run(async () => { const needsValue = ["fill", "type", "select", "press"].includes(actionType); const coordinate = actionType === "click_at" || actionType === "drag"; const wheel = actionType === "wheel"; await request(`/sessions/${sessionId}/actions`, { method: "POST", body: JSON.stringify({ type: actionType, ...(wheel ? { deltaX: Number(wheelDeltaX), deltaY: Number(wheelDeltaY) } : coordinate ? { x: Number(coordX), y: Number(coordY), ...(actionType === "drag" ? { toX: Number(coordEndX), toY: Number(coordEndY) } : {}) } : { selector }), ...(needsValue ? { value: actionValue } : {}) }) }); await refreshEvents(); await refreshDiagnostics(); setNotice("操作已提交"); }); }
  async function closeSession() {
    if (!sessionId) return;
    await run(async () => {
      const closedId = sessionId;
      await request(`/sessions/${closedId}/close`, { method: "POST" });
      setSessionId("");
      setCurrentUrl("");
      setEvents([]);
      setDiagnostics([]);
      setTabs([]);
      resetTraceView();
      try {
        const archived = await request(`/sessions/${closedId}/artifacts`);
        setTraceManifest(archived.manifest || null);
        setNotice(archived.manifest ? "会话已关闭，操作追踪已归档" : "会话已关闭，但没有可用追踪归档");
      } catch {
        setTraceManifest(null);
        resetTraceView();
        setNotice("会话已关闭，追踪归档暂不可用");
      }
      await refreshArchives(1).catch(() => setNotice("会话已关闭，但历史归档列表暂不可用"));
    });
  }
  const healthAlerts = runtimeHealth ? getRuntimeHealthAlerts(runtimeHealth, runtimeHealthError) : [];
  const healthCritical = healthAlerts.some(alert => alert.severity === "critical");
  const healthStatus = runtimeHealthError ? "采集失败" : healthCritical ? "运行异常" : healthAlerts.length ? "需要关注" : "运行正常";
  if (authenticated === null) return <main className="shell"><div className="auth-loading">正在验证登录状态…</div></main>;
  if (!authenticated) return <main className="shell auth-shell"><form className="login-card" onSubmit={login}><div className="brand-mark">L</div><div className="eyebrow">LIXH BROWSER CLOUD</div><h1>登录控制台</h1><p>使用账户凭据访问云端浏览器。</p><label>用户名<input type="text" value={username} onChange={e => setUsername(e.target.value)} autoComplete="username" required /></label><label>密码<input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" required /></label><button className="primary" disabled={busy || !password}>登录</button>{notice && <div className="auth-error">{notice}</div>}</form></main>;
  return <main className="shell">
    <header className="topbar"><a className="brand"><span className="brand-mark">L</span><span>Lixh Browser <small>CLOUD BROWSER</small></span></a><div className="top-status"><span className="status-dot"/>{sessionId ? "会话已建立" : "等待连接"}<span className="divider"/> <ShieldCheck size={15}/> 安全网关 <button className="logout-button" onClick={() => { setNotice(""); setShowPasswordChange(true); }} disabled={busy}>修改密码</button><button className="logout-button" onClick={logout} disabled={busy}>退出</button></div></header>
    {showPasswordChange && <div className="password-dialog-backdrop"><form className="password-dialog" onSubmit={changePassword}><div className="password-dialog-heading"><div><div className="eyebrow">ACCOUNT SECURITY</div><h2>修改登录密码</h2></div><button type="button" className="logout-button" onClick={() => setShowPasswordChange(false)} disabled={busy}>取消</button></div><p>修改后将退出所有控制台登录，并撤销此账户的 OAuth 授权与活动浏览器会话。</p><label>当前密码<input type="password" autoComplete="current-password" value={currentPassword} onChange={e => setCurrentPassword(e.target.value)} required maxLength={1024}/></label><label>新密码（至少 12 个字符）<input type="password" autoComplete="new-password" value={newPassword} onChange={e => setNewPassword(e.target.value)} required minLength={12} maxLength={1024}/></label><label>确认新密码<input type="password" autoComplete="new-password" value={confirmNewPassword} onChange={e => setConfirmNewPassword(e.target.value)} required minLength={12} maxLength={1024}/></label>{notice && <div className="auth-error">{notice}</div>}<button className="primary" disabled={busy || !currentPassword || newPassword.length < 12 || newPassword !== confirmNewPassword}>更新密码并重新登录</button></form></div>}
    <section className="workspace">
      <aside className="sidebar"><div className="side-heading">运行环境</div><button className={profile === "android" ? "device active" : "device"} onClick={() => setProfile("android")}><Smartphone/><span><b>Android 模拟</b><small>Chromium · Pixel 7</small></span></button><button className={profile === "iphone" ? "device active" : "device"} onClick={() => setProfile("iphone")}><TabletSmartphone/><span><b>iPhone 模拟</b><small>WebKit · iPhone 13</small></span></button><div className="side-note"><ShieldCheck size={16}/><span>独立浏览上下文<br/>Cookie / Storage 隔离</span></div><div className="session-card"><div className="side-heading">当前会话</div><div className="session-id">{sessionId || "尚未创建"}</div><button className="outline full" disabled={busy || !sessionId} onClick={closeSession}><X size={14}/> 关闭会话</button></div></aside>
      <section className="main-panel"><div className="page-title"><div><div className="eyebrow">REMOTE BROWSER SESSION</div><h1>云端浏览器</h1><p>在 PC 浏览器中创建并管理隔离的移动浏览会话。</p></div><button className="primary" disabled={busy || !!sessionId} onClick={createSession}><Play size={15}/> 创建会话</button></div>
        {(runtimeHealth || runtimeHealthError) && <section className="runtime-health panel-card"><div className="runtime-health-head"><div><div className="eyebrow">RUNTIME OPERATIONS</div><h3>运行状态</h3><p>{runtimeHealth ? `采样于 ${new Date(runtimeHealth.sampledAt).toLocaleTimeString()}` : "无法读取 Runtime 运行指标"}</p></div><span className={`health-pill ${runtimeHealthError || healthCritical ? "critical" : healthAlerts.length ? "degraded" : ""}`}>{healthStatus}</span></div>{healthAlerts.length > 0 && <div className="runtime-alerts">{healthAlerts.map((alert, index) => <div className={`runtime-alert ${alert.severity}`} key={`${alert.title}-${index}`}><b>{alert.title}</b><span>{alert.detail}</span></div>)}</div>}{runtimeHealth && <><div className="runtime-metrics"><div><small>活动会话 / 上限</small><b>{runtimeHealth.capacity.activeSessions} / {runtimeHealth.capacity.maximumSessions}</b></div><div><small>浏览器标签页</small><b>{runtimeHealth.tabs.active}</b></div><div><small>活动操作</small><b>{runtimeHealth.operations.active}</b></div><div><small>Node RSS</small><b>{(runtimeHealth.process.memoryBytes.rss / 1024 / 1024).toFixed(0)} MB</b></div><div><small>容器内存（含浏览器）</small><b>{runtimeHealth.containerMemory ? `${(runtimeHealth.containerMemory.currentBytes / 1024 / 1024).toFixed(0)} / ${runtimeHealth.containerMemory.limitBytes === null ? "∞" : (runtimeHealth.containerMemory.limitBytes / 1024 / 1024).toFixed(0)} MB` : "不可用"}</b></div><div><small>Heap Used</small><b>{(runtimeHealth.process.memoryBytes.heapUsed / 1024 / 1024).toFixed(0)} MB</b></div><div><small>可用会话槽位</small><b>{runtimeHealth.capacity.availableSessionSlots}</b></div></div><div className="runtime-health-details"><span>Chromium <b className={runtimeHealth.browsers.chromium.state === "connected" ? "good" : ""}>{runtimeHealth.browsers.chromium.state}</b></span><span>WebKit <b className={runtimeHealth.browsers.webkit.state === "connected" ? "good" : ""}>{runtimeHealth.browsers.webkit.state}</b></span><span>Context <b>{runtimeHealth.contexts}</b></span><span>待创建标签 <b>{runtimeHealth.tabs.pendingCreations}</b></span><span>Trace 录制中 <b>{runtimeHealth.tracing.recordingSessions}</b></span><span>Trace 已截断 <b>{runtimeHealth.tracing.truncatedSessions}</b></span>{runtimeHealth.artifactFilesystem && <span>归档卷可用空间 <b>{(runtimeHealth.artifactFilesystem.availableBytes / 1024 / 1024 / 1024).toFixed(1)} GB</b></span>}</div></>}</section>}
        <section className="panel-card extension-panel">
          <div className="card-head"><div><h3>浏览器扩展设备</h3><p>管理已绑定的 Chrome / Edge 扩展设备。</p></div><button className="text-button" disabled={extensionBusy} onClick={() => run(refreshExtensionDevices)}>刷新状态</button></div>
          <div className="extension-toolbar"><button className="outline" disabled={extensionBusy} onClick={createExtensionEnrollment}>生成设备绑定码</button><label className="consent-toggle"><input type="checkbox" checked={promotionConsent} disabled={extensionBusy} onChange={e => updatePromotionConsent(e.target.checked)}/>允许在本机浏览器打开推广网址</label></div>
          {extensionEnrollment && <div className="extension-enrollment"><b>一次性绑定挑战</b><code>{extensionEnrollment.challenge}</code><small>有效至 {new Date(extensionEnrollment.expiresAt).toLocaleString()}。请在扩展弹窗填写 Gateway 地址和此挑战。</small></div>}
          <div className="extension-device-list">{extensionDevices.map(device => <div className="extension-device" key={device.id}><div><b>{device.browserFamily.toUpperCase()} · {device.extensionVersion}</b><small>{device.status === "active" ? "已绑定" : "已撤销"} · 最近在线 {device.lastSeenAt ? new Date(device.lastSeenAt).toLocaleString() : "从未"}</small></div>{device.status === "active" && <button className="text-button danger" disabled={extensionBusy} onClick={() => revokeExtensionDevice(device.id)}>撤销设备</button>}</div>)}{!extensionDevices.length && <div className="quiet-empty">暂无已绑定设备。</div>}</div>
          <div className="extension-device-list promotion-task-list">
            <div className="extension-task-heading"><b>最近推广任务</b><small>只记录打开标签页的结果，不代表广告曝光或点击。</small></div>
            {promotionTasks.map(task => <div className="extension-device" key={task.id}>
              <div><b>{({ queued: "等待派发", sent: "已发送", opened: "已打开标签页", failed: "打开失败", rejected: "已拒绝", expired: "已过期" } as const)[task.status]}</b><small title={task.targetUrl}>{task.targetUrl} · {new Date(task.createdAt).toLocaleString()}</small></div>
              <small>{task.acknowledgedAt ? new Date(task.acknowledgedAt).toLocaleString() : task.expiresAt ? "有效至 " + new Date(task.expiresAt).toLocaleTimeString() : ""}</small>
            </div>)}
            {!promotionTasks.length && <div className="quiet-empty">暂无推广任务记录。</div>}
          </div>
          <p className="extension-note">推广授权默认关闭。授权不代表广告点击或转化；设备离线时不会补发过期任务。</p>
        </section>
        <div className="browser"><div className="browser-toolbar"><div className="nav-icons"><button disabled={!sessionId || busy} onClick={() => historyNavigate("back")} title="后退"><ArrowLeft/></button><button disabled={!sessionId || busy} onClick={() => historyNavigate("forward")} title="前进"><ArrowRight/></button><button disabled={!sessionId || busy} onClick={navigate}><RotateCw/></button></div><form className="address" onSubmit={e => { e.preventDefault(); navigate(); }}><Globe2 size={15}/><input value={address} onChange={e => setAddress(e.target.value)} placeholder="输入 https:// 网站地址" /><button disabled={!sessionId || busy} aria-label="打开网址"><ArrowRight size={16}/></button></form><button className="icon-button" title="刷新事件" disabled={!sessionId || busy} onClick={() => run(refreshEvents)}><Clock3/></button></div>
          <div className="tab-strip">
            <div className="tab-list">{tabs.map(tab => <div className={tab.active ? "browser-tab active" : "browser-tab"} key={tab.tabId}>
              <button className="tab-select" onClick={() => activateTab(tab.tabId)} disabled={busy} title={tab.url}>{tab.title || (tab.url === "about:blank" ? "新标签页" : tab.url)}</button>
              <button className="tab-close" onClick={() => closeTab(tab.tabId)} disabled={busy || tabs.length <= 1} aria-label="关闭标签页">×</button>
            </div>)}</div>
            <button className="new-tab" onClick={createTab} disabled={!sessionId || busy || tabs.length >= 5} title="新建标签页">＋</button>
          </div>
          <div className="viewport">{sessionId && screenshotTick ? <><img className="live-screenshot" src={`/api/lixh-browser/sessions/${sessionId}/screenshot?t=${screenshotTick}`} alt="云端浏览器当前页面截图" onError={() => setScreenshotError(true)} onLoad={() => setScreenshotError(false)} />{screenshotError && <div className="screenshot-warning"><CircleHelp size={22}/><b>暂时无法获取页面画面</b><span>正在自动重试；请检查 Worker 会话和网关连接。</span></div>}</> : <div className="empty-state"><div className="screen-icon"><Monitor size={30}/></div><h2>{sessionId ? "会话已就绪" : "准备启动云端浏览器"}</h2><p>{sessionId ? "打开网页后，云端画面会每 1.5 秒刷新一次。" : "选择左侧设备配置，然后创建一个隔离会话。"}</p>{currentUrl && <span className="current-url">{currentUrl}</span>}<span className="sim-label">{profile === "android" ? "ANDROID · PIXEL 7" : "IOS · IPHONE 13"}</span></div>}</div>
          <div className="browser-footer"><span><span className="status-dot"/> {sessionId ? "Worker session active" : "No active session"}</span><span>截图轮询 · 1.5 秒</span></div>
        </div>
        <form className="action-bar" onSubmit={executeAction}>
          <div className="action-title"><b>页面操作</b><span>CSS Selector 定位、键盘按键与视口坐标点击</span></div>
          <select aria-label="操作类型" value={actionType} onChange={e => setActionType(e.target.value as ActionType)}>
            <option value="click">点击 Click</option><option value="fill">填入 Fill</option><option value="type">逐字输入 Type</option><option value="scroll">滚动到元素 Scroll</option><option value="wait">等待元素 Wait</option><option value="select">下拉选择 Select</option><option value="press">键盘按键 Press</option><option value="click_at">坐标点击 Click at</option><option value="drag">鼠标拖动 Drag</option><option value="wheel">滚轮 Wheel</option>
          </select>
          {actionType === "wheel" ? <><input type="number" min="-2000" max="2000" step="1" value={wheelDeltaX} onChange={e => setWheelDeltaX(e.target.value)} placeholder="水平滚动 ΔX" required/><input type="number" min="-2000" max="2000" step="1" value={wheelDeltaY} onChange={e => setWheelDeltaY(e.target.value)} placeholder="垂直滚动 ΔY" required/></> : actionType === "click_at" || actionType === "drag" ? <><input type="number" min="0" max="5000" value={coordX} onChange={e => setCoordX(e.target.value)} placeholder="起点 X" required/><input type="number" min="0" max="5000" value={coordY} onChange={e => setCoordY(e.target.value)} placeholder="起点 Y" required/>{actionType === "drag" && <><input type="number" min="0" max="5000" value={coordEndX} onChange={e => setCoordEndX(e.target.value)} placeholder="终点 X" required/><input type="number" min="0" max="5000" value={coordEndY} onChange={e => setCoordEndY(e.target.value)} placeholder="终点 Y" required/></>}</> : <input value={selector} onChange={e => setSelector(e.target.value)} placeholder="CSS Selector，例如 button#continue" required maxLength={256}/>}
          {["fill", "type", "select", "press"].includes(actionType) && (actionType === "press" ? <select aria-label="键盘按键" value={actionValue} onChange={e => setActionValue(e.target.value)}><option value="">选择按键</option>{["Enter","Escape","Tab","Shift+Tab","Control+A","Control+C","Control+V","Control+X","Backspace","Delete","ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Home","End","PageUp","PageDown","Space"].map(key => <option key={key} value={key}>{key}</option>)}</select> : <input value={actionValue} onChange={e => setActionValue(e.target.value)} placeholder="输入值" maxLength={2048} required/>)}
          <button className="primary" disabled={!sessionId || busy || (actionType === "wheel" ? (wheelDeltaX === "" || wheelDeltaY === "" || (!Number(wheelDeltaX) && !Number(wheelDeltaY)) || Math.abs(Number(wheelDeltaX)) > 2000 || Math.abs(Number(wheelDeltaY)) > 2000) : (actionType === "click_at" || actionType === "drag") ? (coordX === "" || coordY === "" || (actionType === "drag" && (coordEndX === "" || coordEndY === ""))) : (!selector.trim() || (actionType === "press" && !actionValue)))}>执行</button>
        </form>
        {notice && <div className="notice"><CircleHelp size={16}/>{notice}</div>}
        <section className="panel-card diagnostics-panel">
          <div className="card-head"><div><h3>页面诊断</h3><p>Console / Network · 最近 300 条 · URL 查询参数已隐藏</p></div><button className="text-button" disabled={!sessionId || busy} onClick={() => run(refreshDiagnostics)}>刷新诊断</button></div>
          <div className="diagnostic-filters">
            <button className={diagnosticFilter === "all" ? "active" : ""} onClick={() => setDiagnosticFilter("all")}>全部</button>
            <button className={diagnosticFilter === "console" ? "active" : ""} onClick={() => setDiagnosticFilter("console")}>Console</button>
            <button className={diagnosticFilter === "network" ? "active" : ""} onClick={() => setDiagnosticFilter("network")}>Network</button>
          </div>
          <div className="diagnostic-list">
            {diagnostics.filter(item => diagnosticFilter === "all" || (diagnosticFilter === "console" ? ["console", "pageerror"].includes(item.type) : ["request", "response", "requestfailed"].includes(item.type))).slice(-80).reverse().map(item => <div className="diagnostic-row" key={item.eventId}>
              <span className={item.type === "pageerror" || item.level === "error" || item.type === "requestfailed" || (item.status ?? 0) >= 400 ? "diagnostic-kind error" : "diagnostic-kind"}>{item.type === "pageerror" ? "PAGE ERROR" : item.type.toUpperCase()}</span>
              <div className="diagnostic-detail"><b>{item.level || (item.status ? String(item.status) : item.method || "event")}</b><small>{item.message || item.failure || item.url || "—"}</small></div>
              <span className="diagnostic-meta">{item.durationMs === undefined ? "" : item.durationMs + " ms"}<small>{new Date(item.occurredAt).toLocaleTimeString()}</small></span>
            </div>)}
            {!diagnostics.length && <div className="quiet-empty">暂无诊断事件。打开网页并刷新诊断即可查看 Console 与 Network 活动。</div>}
          </div>
        </section>
        {traceManifest && <section className="panel-card trace-viewer">
          <div className="card-head">
            <div><h3>操作追踪</h3><p>{traceManifest.profile === "android" ? "Android / Chromium" : "iPhone / WebKit"} · {traceManifest.events.length} 个操作 · {traceManifest.diagnostics.length} 条诊断</p></div>
            <div className="trace-header-actions">
              <button className="text-button" onClick={() => setShowScreenshotGallery(value => !value)}>{showScreenshotGallery ? "收起截图库" : `截图库（${traceManifest.screenshots.length}）`}</button>
              {traceManifest.traceAvailable && <a className="text-button" href={API + "/sessions/" + traceManifest.sessionId + "/artifacts/trace.zip"} download="lixh-trace.zip">下载 Playwright Trace</a>}
            </div>
          </div>
          <div className="trace-warning"><ShieldCheck size={14}/> Trace 可能包含网页 DOM、页面内容和网络元数据。下载后请妥善保管。</div>
          {traceManifest.traceTruncated && <div className="trace-warning">本归档的 Playwright Trace 已达到记录上限或大小上限，内容不完整；操作时间线、诊断和保留的步骤截图仍可查看。</div>}
          <div className="trace-tools">
            <input aria-label="搜索追踪内容" value={traceSearch} onChange={event => setTraceSearch(event.target.value)} placeholder="搜索操作、URL、错误、请求…" />
            <div className="trace-filter-group" aria-label="操作筛选">
              {([["all","全部操作"],["navigation","导航"],["action","交互"],["failed","失败"]] as const).map(([value,label]) => <button key={value} className={traceEventFilter === value ? "active" : ""} onClick={() => setTraceEventFilter(value)}>{label}</button>)}
            </div>
          </div>
          {showScreenshotGallery && <div className="trace-gallery">
            <div className="trace-gallery-heading"><b>步骤截图</b><span>{traceManifest.screenshots.length} 张 · 选择图片可放大查看</span></div>
            {traceManifest.screenshots.length ? <div className="trace-gallery-grid">
              {traceManifest.screenshots.map(screenshot => <button className="trace-gallery-item" key={screenshot.name} onClick={() => setSelectedScreenshot(screenshot.name)}>
                <img loading="lazy" src={API + "/sessions/" + traceManifest.sessionId + "/artifacts/" + screenshot.name} alt={"步骤截图 " + screenshot.name} />
                <span>{screenshot.name.replace(/^step-/, "步骤 ").replace(/\.png$/, "")}</span>
              </button>)}
            </div> : <div className="quiet-empty">这份归档没有步骤截图。</div>}
          </div>}
          {(() => {
            const rows = buildNetworkWaterfall(traceManifest.diagnostics);
            if (!rows.length) return <section className="trace-waterfall"><div className="trace-section-heading"><b>网络瀑布</b><span>0 个请求</span></div><div className="quiet-empty">归档中没有可展示的网络请求。</div></section>;
            const origin = Math.min(...rows.map(row => row.startedAt));
            const end = Math.max(...rows.map(row => row.endedAt ?? row.startedAt));
            const span = Math.max(1, end - origin);
            return <section className="trace-waterfall">
              <div className="trace-section-heading"><b>网络瀑布</b><span>{rows.length} 个请求 · 相对时间</span></div>
              <div className="waterfall-axis"><span>请求 / 标签页</span><span>时间轴</span><span>耗时 / 状态</span></div>
              <div className="waterfall-rows">
                {rows.map(row => {
                  const left = Math.max(0, ((row.startedAt - origin) / span) * 100);
                  const elapsed = row.durationMs ?? (row.endedAt === undefined ? 0 : Math.max(0, row.endedAt - row.startedAt));
                  const width = Math.max(1, (elapsed / span) * 100);
                  const label = row.status ? "HTTP " + row.status : row.failed ? "失败" : row.endedAt === undefined ? "进行中/未完成" : "完成";
                  return <div className="waterfall-row" key={row.key}>
                    <div className="waterfall-request"><b>{row.method}</b><small title={row.url}>{row.url}</small><small>Tab {row.tabId.slice(0, 8)}</small></div>
                    <div className="waterfall-track" title={"开始 +" + Math.max(0, row.startedAt - origin) + " ms"}>
                      <i className={row.failed || (row.status ?? 0) >= 400 ? "waterfall-bar error" : "waterfall-bar"} style={{ left: left + "%", width: width + "%" }} />
                    </div>
                    <div className="waterfall-meta"><b className={row.failed || (row.status ?? 0) >= 400 ? "error" : ""}>{elapsed ? elapsed + " ms" : "—"}</b><small>{label}</small></div>
                  </div>;
                })}
              </div>
              <div className="waterfall-note">仅展示请求 URL（不含 query/hash）、方法、状态与耗时；并发请求按采集时间排列，不代表请求之间的因果关系。</div>
            </section>;
          })()}
          <div className="trace-layout">
            <div className="trace-steps">
              <div className="trace-section-heading"><b>操作时间线</b><span>{traceManifest.events.filter(event => {
                const query = traceSearch.trim().toLowerCase();
                const textMatch = !query || [event.action, event.type, event.url, event.error].some(value => (value || "").toLowerCase().includes(query));
                const kindMatch = traceEventFilter === "all" || (traceEventFilter === "failed" ? event.outcome === "failed" || !!event.error : event.type === traceEventFilter);
                return textMatch && kindMatch;
              }).length} / {traceManifest.events.length}</span></div>
              {traceManifest.events.filter(event => {
                const query = traceSearch.trim().toLowerCase();
                const textMatch = !query || [event.action, event.type, event.url, event.error].some(value => (value || "").toLowerCase().includes(query));
                const kindMatch = traceEventFilter === "all" || (traceEventFilter === "failed" ? event.outcome === "failed" || !!event.error : event.type === traceEventFilter);
                return textMatch && kindMatch;
              }).map((event, index) => {
                const relatedDiagnostics = traceManifest.diagnostics.filter(item => event.diagnosticEventIds?.includes(item.eventId));
                const structuredDiagnosis = resolveStructuredDiagnosis(traceManifest, event);
                return <article className="trace-step" key={event.sequence ?? index}>
                <div className={event.outcome === "success" ? "trace-step-marker ok" : "trace-step-marker"}>{event.sequence ?? index + 1}</div>
                <div className="trace-step-content">
                  <div className="trace-step-heading"><b>{event.action || event.type || "操作"}</b><span>{event.durationMs ?? 0} ms</span></div>
                  <small>{event.url || "—"}</small>
                  {event.error && <small className="trace-error">{event.error}</small>}
                  {event.diagnosis && <div className="trace-failure-diagnosis">
                    <div><b>可能原因：{({ selector_not_found: "未找到目标元素", selector_ambiguous: "选择器匹配不唯一", element_not_visible: "目标元素不可见", navigation_failed: "导航未成功", network_failed: "请求传输失败", http_response_error: "HTTP 错误响应", page_error: "页面脚本异常", browser_timeout: "浏览器操作超时", unknown: "原因未确定" } as Record<string, string>)[event.diagnosis.category] || event.diagnosis.category}</b><span>{event.diagnosis.confidence === "high" ? "较强证据" : event.diagnosis.confidence === "medium" ? "有限证据" : "证据不足"} · 启发式判断</span></div>
                    {event.diagnosis.evidence.map((item, evidenceIndex) => <small key={item.source + item.id + evidenceIndex}>{item.source === "diagnostic" ? "诊断 " : "操作 "}{item.id}：{item.detail}</small>)}
                  </div>}
                  {structuredDiagnosis && <div className="trace-structured-diagnosis">
                    <div className="trace-structured-heading"><b>结构化诊断摘要</b><span>{structuredDiagnosis.confidence === "high" ? "较强证据" : structuredDiagnosis.confidence === "medium" ? "有限证据" : "证据不足"} · 启发式</span></div>
                    <p>{structuredDiagnosis.summary}</p>
                    <div className="trace-structured-category">分类：{({ selector_not_found: "未找到目标元素", selector_ambiguous: "选择器匹配不唯一", element_not_visible: "目标元素不可见", navigation_failed: "导航未成功", network_failed: "请求传输失败", http_response_error: "HTTP 错误响应", page_error: "页面脚本异常", browser_timeout: "浏览器操作超时", unknown: "原因未确定" } as Record<string, string>)[structuredDiagnosis.failureCategory] || structuredDiagnosis.failureCategory}</div>
                    <div className="trace-structured-evidence"><b>可追溯证据（{structuredDiagnosis.evidence.length}）</b>
                      {structuredDiagnosis.evidence.map((item, evidenceIndex) => {
                        const diagnostic = item.refType === "diagnostic" ? traceManifest.diagnostics.find(entry => entry.eventId === item.refId) : undefined;
                        return <div className="trace-evidence-row" key={item.refType + item.refId + evidenceIndex}>
                          <span>{item.refType === "diagnostic" ? "诊断事件" : "操作事件"} · {item.refId}</span>
                          {diagnostic ? <>
                            <small>{diagnostic.type.toUpperCase()} · {new Date(diagnostic.occurredAt).toLocaleTimeString()}{diagnostic.method ? " · " + diagnostic.method : ""}{diagnostic.status !== undefined ? " · HTTP " + diagnostic.status : ""}{diagnostic.level ? " · " + diagnostic.level : ""}{diagnostic.durationMs !== undefined ? " · " + diagnostic.durationMs + " ms" : ""}</small>
                            <button type="button" onClick={() => { setTraceSearch(""); setTraceDiagnosticFilter("all"); setFocusedTraceDiagnostic(current => ({ eventId: diagnostic.eventId, revision: (current?.revision ?? 0) + 1 })); }}>定位原始事件</button>
                          </> : <small>当前操作事件 · {event.action || event.type || "操作"} · {event.sequence}</small>}
                        </div>;
                      })}
                    </div>
                    <small className="trace-structured-note">该摘要由规则与采集证据生成，不是 AI 根因结论；请结合下方原始事件核对。</small>
                  </div>}
                  {event.screenshotAvailable && <button className="trace-inline-screenshot" onClick={() => setSelectedScreenshot("step-" + event.sequence + ".png")}><img className="trace-screenshot" loading="lazy" src={API + "/sessions/" + traceManifest.sessionId + "/artifacts/step-" + event.sequence + ".png"} alt={"操作步骤 " + event.sequence + " 页面截图"}/><span>放大查看</span></button>}
                </div>
                {relatedDiagnostics.length > 0 && <div className="trace-related-diagnostics">
                  <b>{relatedDiagnostics.length} 条关联诊断</b>
                  {relatedDiagnostics.slice(0, 8).map(item => <div key={item.eventId}>
                    <span className={item.type === "requestfailed" || item.type === "pageerror" || item.level === "error" || (item.status ?? 0) >= 400 ? "related-error" : ""}>{item.type.toUpperCase()}</span>
                    <small>{item.method ? item.method + " " : ""}{item.url || item.message || item.failure || "—"}{item.status ? " · HTTP " + item.status : ""}</small>
                    {item.durationMs !== undefined && <small>{item.durationMs} ms</small>}
                  </div>)}
                  {relatedDiagnostics.length > 8 && <small>另有 {relatedDiagnostics.length - 8} 条关联诊断</small>}
                </div>}
              </article>
              })}
              {!traceManifest.events.length && <div className="quiet-empty">本次会话没有产生可归档的操作事件。</div>}
              {!!traceManifest.events.length && !traceManifest.events.some(event => {
                const query = traceSearch.trim().toLowerCase();
                const textMatch = !query || [event.action, event.type, event.url, event.error].some(value => (value || "").toLowerCase().includes(query));
                const kindMatch = traceEventFilter === "all" || (traceEventFilter === "failed" ? event.outcome === "failed" || !!event.error : event.type === traceEventFilter);
                return textMatch && kindMatch;
              }) && <div className="quiet-empty">没有符合当前筛选条件的操作。</div>}
            </div>
            <aside className="trace-diagnostics">
              <div className="trace-section-heading"><b>关联诊断</b><span>{traceManifest.diagnostics.filter(item => {
                const query = traceSearch.trim().toLowerCase();
                const textMatch = !query || [item.type, item.level, item.message, item.failure, item.url, item.method, String(item.status ?? "")].some(value => (value || "").toLowerCase().includes(query));
                const isError = item.type === "pageerror" || item.type === "requestfailed" || item.level === "error" || (item.status ?? 0) >= 400;
                const isConsole = item.type === "console" || item.type === "pageerror";
                const isNetwork = ["request","response","requestfailed"].includes(item.type);
                const kindMatch = traceDiagnosticFilter === "all" || (traceDiagnosticFilter === "errors" ? isError : traceDiagnosticFilter === "console" ? isConsole : isNetwork);
                return textMatch && kindMatch;
              }).length} / {traceManifest.diagnostics.length}</span></div>
              <div className="trace-filter-group trace-diagnostic-filters">
                {([["all","全部"],["errors","错误"],["console","Console"],["network","Network"]] as const).map(([value,label]) => <button key={value} className={traceDiagnosticFilter === value ? "active" : ""} onClick={() => setTraceDiagnosticFilter(value)}>{label}</button>)}
              </div>
              {(() => {
                const filtered = traceManifest.diagnostics.filter(item => {
                  const query = traceSearch.trim().toLowerCase();
                  const textMatch = !query || [item.type, item.level, item.message, item.failure, item.url, item.method, String(item.status ?? "")].some(value => (value || "").toLowerCase().includes(query));
                  const isError = item.type === "pageerror" || item.type === "requestfailed" || item.level === "error" || (item.status ?? 0) >= 400;
                  const isConsole = item.type === "console" || item.type === "pageerror";
                  const isNetwork = ["request","response","requestfailed"].includes(item.type);
                  const kindMatch = traceDiagnosticFilter === "all" || (traceDiagnosticFilter === "errors" ? isError : traceDiagnosticFilter === "console" ? isConsole : isNetwork);
                  return textMatch && kindMatch;
                });
                const recent = filtered.slice(-100);
                const focused = focusedTraceDiagnostic ? filtered.find(item => item.eventId === focusedTraceDiagnostic.eventId) : undefined;
                const visible = focused && !recent.some(item => item.eventId === focused.eventId) ? [...recent, focused] : recent;
                return visible.reverse().map(item => <div id={"trace-diagnostic-" + item.eventId} className={"trace-diagnostic" + (focusedTraceDiagnostic?.eventId === item.eventId ? " focused" : "")} key={item.eventId}>
                <span className={item.type === "pageerror" || item.level === "error" || item.type === "requestfailed" || (item.status ?? 0) >= 400 ? "diagnostic-kind error" : "diagnostic-kind"}>{item.type.toUpperCase()}</span>
                <small>{item.method ? item.method + " " : ""}{item.message || item.failure || item.url || "—"}{item.status ? ` · HTTP ${item.status}` : ""}</small>
                <time>{new Date(item.occurredAt).toLocaleTimeString()}{item.durationMs === undefined ? "" : ` · ${item.durationMs} ms`}</time>
              </div>);
              })()}
              {!traceManifest.diagnostics.length && <div className="quiet-empty">没有捕获到诊断事件。</div>}
              {!!traceManifest.diagnostics.length && !traceManifest.diagnostics.some(item => {
                const query = traceSearch.trim().toLowerCase();
                const textMatch = !query || [item.type, item.level, item.message, item.failure, item.url, item.method, String(item.status ?? "")].some(value => (value || "").toLowerCase().includes(query));
                const isError = item.type === "pageerror" || item.type === "requestfailed" || item.level === "error" || (item.status ?? 0) >= 400;
                const isConsole = item.type === "console" || item.type === "pageerror";
                const isNetwork = ["request","response","requestfailed"].includes(item.type);
                const kindMatch = traceDiagnosticFilter === "all" || (traceDiagnosticFilter === "errors" ? isError : traceDiagnosticFilter === "console" ? isConsole : isNetwork);
                return textMatch && kindMatch;
              }) && <div className="quiet-empty">没有符合当前筛选条件的诊断。</div>}
            </aside>
          </div>
          {selectedScreenshot && <div className="trace-image-overlay" role="dialog" aria-modal="true" aria-label="步骤截图预览" onClick={() => setSelectedScreenshot(null)}>
            <div className="trace-image-dialog" onClick={event => event.stopPropagation()}>
              <div><b>{selectedScreenshot}</b><button className="text-button" onClick={() => setSelectedScreenshot(null)}>关闭</button></div>
              <img src={API + "/sessions/" + traceManifest.sessionId + "/artifacts/" + selectedScreenshot} alt={selectedScreenshot} />
            </div>
          </div>}
        </section>}
        <section className="panel-card archive-panel">
          <div className="card-head">
            <div><h3>历史归档</h3><p>已关闭会话的操作追踪 · 自动保留至到期时间</p></div>
            <button className="text-button" disabled={archivesLoading || busy} onClick={() => refreshArchives(1)}>刷新</button>
          </div>
          {archivesLoading && <div className="quiet-empty">正在读取归档…</div>}
          {!archivesLoading && !archives.length && <div className="quiet-empty">暂无可用历史归档。关闭浏览会话后，追踪记录会出现在这里。</div>}
          {!!archives.length && <div className="archive-list">
            {archives.map(archive => <article className="archive-row" key={archive.sessionId}>
              <div className="archive-main">
                <b>{archive.profile === "android" ? "Android / Chromium" : "iPhone / WebKit"}</b>
                <small>关闭于 {new Date(archive.closedAt).toLocaleString()}</small>
                <small>{archive.eventCount} 个操作 · {archive.diagnosticCount} 条诊断 · {archive.screenshotCount} 张截图</small>
                <small>保留至 {new Date(archive.expiresAt).toLocaleString()}</small>
              </div>
              <div className="archive-actions">
                <button className="outline" disabled={busy} onClick={() => openArchive(archive.sessionId)}>查看追踪</button>
                {archive.traceAvailable && <a className="text-button" href={`${API}/sessions/${archive.sessionId}/artifacts/trace.zip`} download="lixh-trace.zip">下载 ZIP</a>}
                <button className="text-button archive-delete" disabled={busy} onClick={() => deleteArchive(archive.sessionId)}>删除</button>
              </div>
            </article>)}
          </div>}
          <div className="archive-pagination">
            <button className="outline" disabled={archivesLoading || archivePage <= 1} onClick={() => refreshArchives(archivePage - 1)}>上一页</button>
            <span>第 {archivePage} 页</span>
            <button className="outline" disabled={archivesLoading || !archivesHasMore} onClick={() => refreshArchives(archivePage + 1)}>下一页</button>
          </div>
        </section>
        <div className="bottom-grid"><section className="panel-card"><div className="card-head"><div><h3>操作记录</h3><p>当前会话的导航与动作事件</p></div><button className="text-button" disabled={!sessionId || busy} onClick={() => run(refreshEvents)}>刷新记录</button></div>{events.length ? <div className="event-list">{events.map((ev,i)=><div className="event" key={ev.sequence ?? i}><span className={ev.outcome === "success" ? "event-mark ok" : "event-mark"}>{ev.outcome === "success" ? "✓" : "!"}</span><div><b>{ev.action || ev.type || "event"}</b><small>{ev.url || "—"}</small></div><time>{ev.durationMs ?? 0} ms</time></div>)}</div> : <div className="quiet-empty">暂无事件记录</div>}</section><section className="panel-card"><div className="card-head"><div><h3>会话信息</h3><p>隔离环境与安全状态</p></div></div><div className="info-row"><span>运行配置</span><b>{profile === "android" ? "Android / Chromium" : "iPhone / WebKit"}</b></div><div className="info-row"><span>网络策略</span><b className="muted">HTTPS 限制 · SSRF 检查</b></div><div className="info-row"><span>会话存储</span><b>独立 BrowserContext</b></div><div className="info-row"><span>实时画面</span><b className="muted">截图轮询（非视频流）</b></div></section></div>
      </section>
    </section>
    <footer>Lixh Browser Cloud · 移动浏览器模拟不等同于真实 Android / iOS 或微信客户端。</footer>
  </main>;
}