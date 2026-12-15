import type { DiagnosticEvent, TimelineEvent } from "./session-manager.js";
export function diagnoseTimelineFailures(events: TimelineEvent[], diagnostics: DiagnosticEvent[]): TimelineEvent[] {
  const byId = new Map(diagnostics.map(item => [item.eventId, item]));
  return events.map(event => {
    if (event.outcome !== "failed" && !event.error) return { ...event };
    const related = (event.diagnosticEventIds ?? []).map(id => byId.get(id)).filter((item): item is DiagnosticEvent => Boolean(item));
    const evidence: { source: "operation" | "diagnostic"; id: string; detail: string }[] = [];
    const operation = (detail: string) => evidence.push({ source: "operation", id: String(event.sequence), detail });
    const diagnostic = (item: DiagnosticEvent, detail: string) => evidence.push({ source: "diagnostic", id: item.eventId, detail });
    const context = event.failureContext;
    let category: NonNullable<TimelineEvent["diagnosis"]>["category"] = "unknown";
    let confidence: NonNullable<TimelineEvent["diagnosis"]>["confidence"] = "low";
    const failedRequests = related.filter(item => item.type === "requestfailed");
    const httpErrors = related.filter(item => item.type === "response" && (item.status ?? 0) >= 400);
    const pageErrors = related.filter(item => item.type === "pageerror");
    if (failedRequests.length) {
      category = "network_failed"; confidence = "medium";
      for (const item of failedRequests) diagnostic(item, "同一标签页时间窗口内发生请求传输失败；时间关联不证明因果关系");
      for (const item of httpErrors) diagnostic(item, "另有 HTTP " + item.status + " 响应；不是传输层失败");
      for (const item of pageErrors) diagnostic(item, "另有页面未捕获异常；与操作的因果关系未确认");
    } else if (context?.stage === "locate" && context.selectorMatchCount === 0) {
      category = "selector_not_found"; confidence = "high"; operation("选择器查询结果为 0 个元素");
    } else if (context?.stage === "locate" && typeof context.selectorMatchCount === "number" && context.selectorMatchCount > 1) {
      category = "selector_ambiguous"; confidence = "high"; operation("选择器匹配到多个元素");
    } else if (context?.stage === "visible" && context.elementVisible === false) {
      category = "element_not_visible"; confidence = "high"; operation("Playwright 可见性检查返回 false");
    } else if (context?.errorName === "TimeoutError" || /TimeoutError/.test(event.error ?? "")) {
      category = "browser_timeout"; confidence = "high"; operation("操作抛出 Playwright TimeoutError");
    } else if (httpErrors.length) {
      category = "http_response_error"; confidence = "medium";
      for (const item of httpErrors) diagnostic(item, "收到 HTTP " + item.status + " 响应；这不是传输层失败");
    } else if (pageErrors.length) {
      category = "page_error"; confidence = "medium";
      for (const item of pageErrors) diagnostic(item, "页面发生未捕获异常");
    } else if (event.type === "navigation" || context?.stage === "navigation" || context?.stage === "history_navigation") {
      category = "navigation_failed"; confidence = "medium"; operation("浏览器导航操作未成功");
    } else if (context?.stage) {
      operation("操作失败阶段：" + context.stage);
    }
    return { ...event, diagnosis: { category, confidence, heuristic: true, evidence } };
  });
}


export type StructuredDiagnosisSummary = {
  schemaVersion: 1;
  operation: { sequence: number; tabId: string; startedAt: string; completedAt: string };
  summary: string;
  failureCategory: NonNullable<TimelineEvent["diagnosis"]>["category"];
  confidence: NonNullable<TimelineEvent["diagnosis"]>["confidence"];
  heuristic: true;
  evidence: Array<
    | { refType: "operation"; refId: string; detail: string }
    | { refType: "diagnostic"; refId: string; detail: string }
  >;
};

const diagnosisLabels: Record<StructuredDiagnosisSummary["failureCategory"], string> = {
  selector_not_found: "未找到目标元素",
  selector_ambiguous: "目标元素匹配不唯一",
  element_not_visible: "目标元素不可见",
  navigation_failed: "页面导航未成功",
  network_failed: "检测到请求传输失败",
  http_response_error: "服务器返回 HTTP 错误状态",
  page_error: "页面发生未捕获异常",
  browser_timeout: "浏览器操作超时",
  unknown: "现有证据不足以确定失败类型"
};

export function buildStructuredDiagnosisSummaries(events: TimelineEvent[]): StructuredDiagnosisSummary[] {
  return events
    .filter(event => event.outcome === "failed" || Boolean(event.error))
    .map(event => {
      const diagnosis = event.diagnosis;
      const failureCategory = diagnosis?.category ?? "unknown";
      const confidence = diagnosis?.confidence ?? "low";
      const evidence: StructuredDiagnosisSummary["evidence"] = [];
      for (const item of diagnosis?.evidence ?? []) {
        if (item.source === "operation" && item.id === String(event.sequence)) {
          evidence.push({ refType: "operation", refId: item.id, detail: item.detail });
        } else if (item.source === "diagnostic" && (event.diagnosticEventIds ?? []).includes(item.id)) {
          evidence.push({ refType: "diagnostic", refId: item.id, detail: item.detail });
        }
      }
      const safeCategory = evidence.length === 0 ? "unknown" : failureCategory;
      return {
        schemaVersion: 1 as const,
        operation: {
          sequence: event.sequence,
          tabId: event.tabId,
          startedAt: event.startedAt,
          completedAt: event.completedAt
        },
        summary: diagnosisLabels[safeCategory],
        failureCategory: safeCategory,
        confidence: evidence.length === 0 ? "low" as const : confidence,
        heuristic: true as const,
        evidence
      };
    });
}
