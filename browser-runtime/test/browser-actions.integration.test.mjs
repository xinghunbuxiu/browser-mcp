import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeviceContext, SessionManager } from "../dist/session-manager.js";
import { chromium } from "playwright";

const html = `<!doctype html>
<html><head><title>Lixh Browser integration fixture</title></head>
<body>
  <form>
    <label>Email <input id="email" type="text"></label>
    <label>Code <input id="code" type="text"></label>
    <label>Choice <select id="choice"><option value="one">One</option><option value="two">Two</option></select></label>
    <button id="continue" type="button">Continue</button>
    <button id="open-popup" type="button" onclick="window.open(&quot;/popup&quot;,&quot;_blank&quot;)">Open popup</button>
    <a id="open-target" href="/target" target="_blank">Open target blank</a>
    <p id="result" role="status">Not started</p>
    <div role="list">${Array.from({ length: 40 }, (_, index) => "<div role=\"listitem\">Snapshot item " + (index + 1) + "</div>").join("")}</div>
    <div id="never-visible" style="display:none">Hidden fixture element</div>\n    <div style="height:1600px"></div>
    <div id="below">Below the fold</div>
  </form>
  <script>
    document.querySelector("#continue").addEventListener("click", () => {
      document.querySelector("#result").textContent = "continued";
    });
    console.info("diagnostic-ready");
    console.warn("password=should-not-leak");
    fetch("/api?token=secret").catch(() => undefined);
    fetch("/abort").catch(() => undefined);
    setTimeout(() => { throw new Error("fixture page exception"); }, 0);
  </script>
</body></html>`;

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://fixture.local");
  if (url.pathname === "/abort") {
    req.socket.destroy();
    return;
  }
  if (url.pathname === "/api") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("fixture server failed to bind");
const fixtureUrl = `http://127.0.0.1:${address.port}/`;

after(async () => {
  await new Promise(resolve => server.close(resolve));
});

test("real browser navigation, structured actions and JPEG screenshot work end-to-end", { timeout: 120_000 }, async () => {
  // This validator is deliberately test-only: production retains HTTPS/public-DNS validation.
  const testOnlyValidator = async input => ({ ok: true, url: new URL(input) });
  const manager = new SessionManager(testOnlyValidator);
  let session;
  try {
    session = await manager.create("android");
    const navigation = await manager.navigate(session.sessionId, fixtureUrl);
    assert.equal(navigation.outcome, "success");
    assert.equal(navigation.screenshotAvailable, true);

    const runtimePage = manager.sessions.get(session.sessionId).pages.values().next().value;
    await runtimePage.waitForTimeout(250);
    const diagnostics = manager.listDiagnostics(session.sessionId, { limit: 300 });
    assert.ok(diagnostics.some(event => event.type === "console" && event.level === "info" && event.message.includes("diagnostic-ready")));
    assert.ok(diagnostics.some(event => event.type === "console" && event.level === "warn" && event.message.includes("[redacted]")));
    assert.ok(diagnostics.some(event => event.type === "pageerror" && event.message.includes("fixture page exception")));
    assert.ok(diagnostics.some(event => event.type === "request" && event.url.endsWith("/api")));
    assert.ok(diagnostics.some(event => event.type === "response" && event.status === 200));
    assert.ok(diagnostics.some(event => event.type === "requestfailed" && event.url.endsWith("/abort")));
    assert.ok(diagnostics.every(event => !event.url?.includes("?") && !event.url?.includes("#")));
    assert.ok(!JSON.stringify(diagnostics).includes("should-not-leak"));
    assert.ok(!JSON.stringify(diagnostics).includes("token=secret"));
    assert.ok(manager.listDiagnostics(session.sessionId, { limit: 1 }).length <= 1);
    assert.ok(manager.listDiagnostics(session.sessionId, { types: ["pageerror"] }).every(event => event.type === "pageerror"));

    const accessibility = await manager.accessibilitySnapshot(session.sessionId);
    assert.equal(accessibility.title, "Lixh Browser integration fixture");
    assert.match(accessibility.snapshot, /Email/);
    assert.match(accessibility.snapshot, /Continue/);
    assert.equal(accessibility.truncated, false);
    const emailReference = accessibility.references.find(reference => reference.name === "Email");
    const continueReference = accessibility.references.find(reference => reference.name === "Continue");
    assert.ok(emailReference, "snapshot should expose the Email input reference");
    assert.ok(continueReference, "snapshot should expose the Continue button reference");
    const sessionState = manager.sessions.get(session.sessionId);
    assert.equal(sessionState.activePageId.value, accessibility.tabId);
    assert.equal(sessionState.snapshotIds.get(accessibility.tabId), accessibility.snapshotId);
    assert.equal(sessionState.elementReferences.has(emailReference.id), true);
    assert.equal(sessionState.elementReferences.get(emailReference.id).documentVersion, sessionState.documentVersions.get(accessibility.tabId));

    const fillByReference = await manager.executeAction(session.sessionId, {
      type: "fill_ref", ref_id: emailReference.id, snapshot_id: accessibility.snapshotId, value: "ref@example.invalid"
    });
    assert.equal(fillByReference.outcome, "success");
    const clickByReference = await manager.executeAction(session.sessionId, {
      type: "click_ref", ref_id: continueReference.id, snapshot_id: accessibility.snapshotId
    });
    assert.equal(clickByReference.outcome, "success");
    const afterReferenceActions = await manager.accessibilitySnapshot(session.sessionId);
    assert.match(afterReferenceActions.snapshot, /continued/);

    const boundedAccessibility = await manager.accessibilitySnapshot(session.sessionId, 1000);
    assert.ok(boundedAccessibility.snapshot.length <= 1000);
    assert.equal(boundedAccessibility.truncated, true);
    const boundedContinueReference = boundedAccessibility.references.find(reference => reference.name === "Continue");
    assert.ok(boundedContinueReference, "bounded snapshot should retain the visible button reference");

    const secondNavigation = await manager.navigate(session.sessionId, fixtureUrl + "second");
    await assert.rejects(
      manager.executeAction(session.sessionId, {
        type: "click_ref", ref_id: boundedContinueReference.id, snapshot_id: boundedAccessibility.snapshotId
      }),
      /stale element reference/
    );
    assert.equal(secondNavigation.outcome, "success");
    const back = await manager.traverseHistory(session.sessionId, "back");
    assert.equal(back.outcome, "success");
    assert.match(back.url, /127\.0\.0\.1:\d+\/$/);
    const forward = await manager.traverseHistory(session.sessionId, "forward");
    assert.equal(forward.outcome, "success");
    assert.match(forward.url, /\/second$/);

    const tabSwitchSnapshot = await manager.accessibilitySnapshot(session.sessionId);
    const tabSwitchReference = tabSwitchSnapshot.references.find(reference => reference.name === "Continue");
    assert.ok(tabSwitchReference);
    await manager.createTab(session.sessionId);
    await manager.activateTab(session.sessionId, tabSwitchSnapshot.tabId);
    await assert.rejects(
      manager.executeAction(session.sessionId, {
        type: "click_ref", ref_id: tabSwitchReference.id, snapshot_id: tabSwitchSnapshot.snapshotId
      }),
      /stale element reference/
    );

    const actions = [
      { type: "fill", selector: "#email", value: "user@example.invalid" },
      { type: "type", selector: "#code", value: "1234" },
      { type: "select", selector: "#choice", value: "two" },
      { type: "scroll", selector: "#below" },
      { type: "wheel", deltaX: 0, deltaY: -600 },
      { type: "wait", selector: "#result" },
      { type: "press", selector: "#code", value: "Enter" },
      { type: "click_at", x: 20, y: 20 },
      { type: "drag", x: 10, y: 10, toX: 40, toY: 40 },
      { type: "click", selector: "#continue" }
    ];
    for (const action of actions) {
      const event = await manager.executeAction(session.sessionId, action);
      assert.equal(event.outcome, "success", `${action.type} should execute in Chromium`);
      assert.equal(event.action, action.type);
    }

    const events = manager.listEvents(session.sessionId);
    assert.equal(events?.length, 16);
    assert.deepEqual(events?.slice(-actions.length).map(event => event.action), actions.map(action => action.type));

    const screenshot = await manager.screenshot(session.sessionId);
    assert.ok(screenshot.length > 4);
    assert.equal(screenshot[0], 0xff);
    assert.equal(screenshot[1], 0xd8);
  } finally {
    if (session) await manager.close(session.sessionId);
    await manager.shutdown();
  }
});


test("tab creation registration and active-tab fallback remain deterministic", { timeout: 120_000 }, async () => {
  const testOnlyValidator = async input => ({ ok: true, url: new URL(input) });
  const manager = new SessionManager(testOnlyValidator);
  let session;
  try {
    session = await manager.create("android");
    const first = (await manager.listTabs(session.sessionId))[0];
    const second = await manager.createTab(session.sessionId);
    const third = await manager.createTab(session.sessionId);
    let tabs = await manager.listTabs(session.sessionId);
    assert.equal(tabs.length, 3, "createTab must register every page before returning");
    assert.equal(tabs.find(tab => tab.tabId === third.tabId)?.active, true);

    await manager.activateTab(session.sessionId, second.tabId);
    const activePageHasFocus = await manager.executeAction(session.sessionId, {
      type: "wait", selector: "body"
    });
    assert.equal(activePageHasFocus.outcome, "success", "activated tab remains actionable");
    await manager.closeTab(session.sessionId, first.tabId);
    tabs = await manager.listTabs(session.sessionId);
    assert.equal(tabs.find(tab => tab.tabId === second.tabId)?.active, true,
      "closing an inactive tab must preserve the active tab");

    await manager.closeTab(session.sessionId, second.tabId);
    tabs = await manager.listTabs(session.sessionId);
    assert.equal(tabs.length, 1);
    assert.equal(tabs[0].tabId, third.tabId);
    assert.equal(tabs[0].active, true, "closing the active tab must fall back to a remaining tab");
  } finally {
    if (session) await manager.close(session.sessionId);
    await manager.shutdown();
  }
});


test("a crashed last tab is replaced with a clean usable tab", { timeout: 60_000 }, async () => {
  if (process.platform === "linux") await writeFile("/proc/self/coredump_filter", "0\n");
  const validator = async input => ({ ok: true, url: new URL(input) });
  let capturedContext;
  const contextFactory = async (browser, profile) => {
    capturedContext = await createDeviceContext(browser, profile);
    return capturedContext;
  };
  const manager = new SessionManager(validator, contextFactory);
  let session;
  try {
    session = await manager.create("android");
    const original = (await manager.listTabs(session.sessionId))[0];
    const page = capturedContext.pages()[0];
    await page.goto(fixtureUrl);
    const cdp = await capturedContext.newCDPSession(page);
    const browserCdp = await capturedContext.browser().newBrowserCDPSession();
    await browserCdp.send("Target.setDiscoverTargets", { discover: true });
    const { targetInfos } = await browserCdp.send("Target.getTargets");
    const target = targetInfos.find(item => item.type === "page" && item.url === fixtureUrl);
    assert.ok(target);
    await cdp.send("Inspector.enable");
    const crashSignal = new Promise(resolve => {
      cdp.once("Inspector.targetCrashed", () => resolve("inspector"));
      browserCdp.on("Target.targetCrashed", event => {
        if (event.targetId === target.targetId) resolve("browser");
      });
    });
    const pageCrashed = new Promise(resolve => page.once("crash", resolve));
    void cdp.send("Page.crash").catch(() => undefined);
    await Promise.race([
      crashSignal,
      new Promise((_, reject) => setTimeout(() => reject(new Error("renderer crash signal timed out")), 10_000))
    ]);
    await Promise.race([
      pageCrashed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Playwright crash event timed out")), 5_000))
    ]);
    await browserCdp.detach().catch(() => undefined);

    let tabs = [];
    for (let attempt = 0; attempt < 100; attempt += 1) {
      tabs = await manager.listTabs(session.sessionId);
      if (tabs.length === 1 && tabs[0].tabId !== original.tabId) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(tabs.length, 1, "the session should recover one replacement tab");
    assert.notEqual(tabs[0].tabId, original.tabId);
    assert.equal(tabs[0].active, true);
    // Chromium can briefly report an internal "nullblank" URL after a
    // renderer crash. Validate the replacement by exercising real page
    // operations rather than asserting a browser-internal URL string.
    const action = await manager.executeAction(session.sessionId, { type: "wait", selector: "body" });
    assert.equal(action.outcome, "success", "the replacement tab must accept browser operations");
    const navigation = await manager.navigate(session.sessionId, fixtureUrl);
    assert.equal(navigation.outcome, "success", "the replacement tab must navigate after recovery");
    assert.equal(navigation.url, new URL(fixtureUrl).origin + new URL(fixtureUrl).pathname);
  } finally {
    if (session) await manager.close(session.sessionId);
    await manager.shutdown();
  }
});

test("native Playwright can open a nested popup from a popup page", { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  let context;
  try {
    context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const opener = await context.newPage();
    await opener.goto(fixtureUrl);
    const firstPopupPromise = context.waitForEvent("page");
    await opener.locator("#open-popup").click();
    const popup = await firstPopupPromise;
    await popup.waitForLoadState("domcontentloaded");
    await popup.locator("#open-popup").waitFor({ state: "visible" });
    const nestedPopupPromise = context.waitForEvent("page");
    await popup.bringToFront();
    await popup.locator("#open-popup").click({ timeout: 10_000 });
    const nested = await nestedPopupPromise;
    await nested.waitForLoadState("domcontentloaded");
    assert.match(nested.url(), /\/popup$/);
  } finally {
    await context?.close().catch(() => undefined);
    await browser.close();
  }
});

test("popup pages are registered, switchable and capped per session", { timeout: 120_000 }, async () => {
  const testOnlyValidator = async input => ({ ok: true, url: new URL(input) });
  const manager = new SessionManager(testOnlyValidator);
  let session;
  try {
    session = await manager.create("android");
    const first = await manager.listTabs(session.sessionId);
    assert.equal(first.length, 1);
    const firstId = first[0].tabId;
    const navigation = await manager.navigate(session.sessionId, fixtureUrl);
    assert.equal(navigation.outcome, "success");
    const popupAction = await manager.executeAction(session.sessionId, { type: "click", selector: "#open-popup" });
    assert.equal(popupAction.outcome, "success");
    let tabs = [];
    for (let i = 0; i < 30; i++) {
      tabs = await manager.listTabs(session.sessionId);
      if (tabs.length === 2) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(tabs.length, 2, "window.open popup should be registered");
    const popup = tabs.find(tab => tab.tabId !== firstId);
    assert.ok(popup);
    assert.equal(popup.active, true);
    // A page event fires before its navigation necessarily commits. Wait for
    // the popup document to load before interacting with its DOM.
    for (let i = 0; i < 60; i++) {
      tabs = await manager.listTabs(session.sessionId);
      const loadedPopup = tabs.find(tab => tab.tabId === popup.tabId);
      if (loadedPopup?.url.endsWith("/popup") && loadedPopup.title === "Lixh Browser integration fixture") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const loadedPopup = tabs.find(tab => tab.tabId === popup.tabId);
    assert.equal(loadedPopup?.url.endsWith("/popup"), true, "popup navigation should finish");
    assert.equal(loadedPopup?.title, "Lixh Browser integration fixture", "popup document should be ready");
    const popupButtonReady = await manager.executeAction(session.sessionId, { type: "wait", selector: "#open-popup" });
    assert.equal(popupButtonReady.outcome, "success", "popup button should be visible before click");
    const nestedPopup = await manager.executeAction(session.sessionId, { type: "click", selector: "#open-popup" });
    assert.equal(nestedPopup.outcome, "success", nestedPopup.error ?? "nested popup click failed");
    for (let i = 0; i < 30; i++) {
      tabs = await manager.listTabs(session.sessionId);
      if (tabs.length === 3) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(tabs.length, 3, "nested popup should be registered");
    await manager.activateTab(session.sessionId, firstId);
    tabs = await manager.listTabs(session.sessionId);
    assert.equal(tabs.find(tab => tab.tabId === firstId).active, true);
    const targetBlank = await manager.executeAction(session.sessionId, { type: "click", selector: "#open-target" });
    assert.equal(targetBlank.outcome, "success");
    for (let i = 0; i < 30; i++) {
      tabs = await manager.listTabs(session.sessionId);
      if (tabs.length === 4) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(tabs.length, 4, "target=_blank page should be registered");
    for (const tab of tabs.filter(item => item.tabId !== firstId)) await manager.closeTab(session.sessionId, tab.tabId);
    assert.equal((await manager.listTabs(session.sessionId)).length, 1);
    for (let i = 0; i < 4; i++) await manager.createTab(session.sessionId);
    assert.equal((await manager.listTabs(session.sessionId)).length, 5);
    await assert.rejects(() => manager.createTab(session.sessionId), /tab capacity reached/);
    const remaining = await manager.listTabs(session.sessionId);
    for (const tab of remaining.filter(item => item.tabId !== firstId)) await manager.closeTab(session.sessionId, tab.tabId);
    assert.equal((await manager.listTabs(session.sessionId)).length, 1);
    await assert.rejects(() => manager.closeTab(session.sessionId, firstId), /cannot close the last tab/);
  } finally {
    if (session) await manager.close(session.sessionId);
    await manager.shutdown();
  }
});


test("concurrent creates respect session capacity", { timeout: 120_000 }, async () => {
  const validator = async input => ({ ok: true, url: new URL(input) });
  const manager = new SessionManager(validator);
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => manager.create("android")));
  try {
    assert.equal(results.filter(item => item.status === "fulfilled").length, 8);
    assert.equal(results.filter(item => item.status === "rejected").length, 2);
    assert.ok(results.filter(item => item.status === "rejected").every(item => /capacity/.test(item.reason?.message ?? "")));
  } finally {
    await manager.shutdown();
  }
});


test("failed session setup closes its context and removes partial artifacts", { timeout: 120_000 }, async () => {
  const validator = async input => ({ ok: true, url: new URL(input) });
  const artifactRoot = await mkdtemp(join(tmpdir(), "lixh-browser-create-cleanup-"));
  let contextClosed = false;
  const contextFactory = async (browser, profile) => {
    const context = await createDeviceContext(browser, profile);
    const originalClose = context.close.bind(context);
    context.close = async () => {
      contextClosed = true;
      await originalClose();
    };
    context.newPage = async () => {
      throw new Error("injected page creation failure");
    };
    return context;
  };
  const manager = new SessionManager(validator, contextFactory, artifactRoot);
  try {
    await assert.rejects(() => manager.create("android"), /injected page creation failure/);
    assert.equal(contextClosed, true, "context must be closed after setup failure");
    assert.deepEqual(await readdir(artifactRoot), [], "partial trace/artifact directory must be removed");
  } finally {
    await manager.shutdown();
    await rm(artifactRoot, { recursive: true, force: true });
  }
});


test("a crashed Chromium tab is removed and another tab remains usable", { timeout: 120_000 }, async () => {
  // Linux may spend longer writing a renderer core dump than the crash
  // notification timeout. Exclude memory mappings for this test process;
  // Chromium inherits the setting, while production browser settings remain
  // unchanged.
  if (process.platform === "linux") {
    await writeFile("/proc/self/coredump_filter", "0\n");
  }
  const validator = async input => ({ ok: true, url: new URL(input) });
  let capturedContext;
  const contextFactory = async (browser, profile) => {
    capturedContext = await createDeviceContext(browser, profile);
    return capturedContext;
  };
  const manager = new SessionManager(validator, contextFactory);
  let session;
  let pageCdp;
  try {
    session = await manager.create("android");
    const initialTabs = await manager.listTabs(session.sessionId);
    assert.equal(initialTabs.length, 1);
    const crashedPage = capturedContext.pages()[0];
    await crashedPage.goto(fixtureUrl);
    const survivingTab = await manager.createTab(session.sessionId);

    // Observe the renderer-level CDP signal as well as Playwright's public
    // Page crash event. Do not detach after a renderer crash: the target may
    // already be gone, and CDP detach can remain pending until context cleanup.
    pageCdp = await capturedContext.newCDPSession(crashedPage);
    // Observe the page session and the browser target registry independently.
    // This distinguishes a renderer crash from target destruction or a
    // debugging-session detach without relying on a single event channel.
    const browserCdp = await capturedContext.browser().newBrowserCDPSession();
    await browserCdp.send("Target.setDiscoverTargets", { discover: true });
    const { targetInfos } = await browserCdp.send("Target.getTargets");
    const pageTarget = targetInfos.find(target =>
      target.type === "page" && target.url === fixtureUrl
    );
    assert.ok(pageTarget, "the crashed page must have a browser-level CDP target");

    await pageCdp.send("Inspector.enable");
    let commandError;
    let inspectorDetachReason;
    let browserCrash;
    const inspectorTargetCrashed = new Promise(resolve => {
      pageCdp.once("Inspector.targetCrashed", resolve);
    });
    const inspectorDetached = new Promise(resolve => {
      pageCdp.once("Inspector.detached", event => {
        inspectorDetachReason = event.reason;
        resolve(event);
      });
    });
    const browserTargetCrashed = new Promise(resolve => {
      browserCdp.on("Target.targetCrashed", event => {
        if (event.targetId === pageTarget.targetId) {
          browserCrash = event;
          resolve(event);
        }
      });
    });
    const pageCrashed = new Promise(resolve => crashedPage.once("crash", resolve));
    void pageCdp.send("Page.crash").catch(error => {
      commandError = String(error);
    });
    let crashTimer;
    try {
      const crashSignal = await Promise.race([
        inspectorTargetCrashed.then(event => ({ source: "Inspector.targetCrashed", event })),
        browserTargetCrashed.then(event => ({ source: "Target.targetCrashed", event })),
        inspectorDetached.then(event => ({ source: "Inspector.detached", event })),
        new Promise((_, reject) => {
          crashTimer = setTimeout(
            () => reject(new Error(
              `Chromium renderer crash was not observed; Page.crash command: ${commandError ?? "pending"}; ` +
              `Inspector.detached: ${inspectorDetachReason ?? "not observed"}; ` +
              `Target.targetCrashed: ${browserCrash ? JSON.stringify(browserCrash) : "not observed"}`
            )),
            10_000
          );
        })
      ]);
      assert.notEqual(crashSignal.source, "Inspector.detached",
        `CDP session detached before crash notification: ${inspectorDetachReason}`);
      clearTimeout(crashTimer);
      crashTimer = undefined;
      await Promise.race([
        pageCrashed,
        new Promise((_, reject) => {
          crashTimer = setTimeout(
            () => reject(new Error(
              `Playwright Page crash event did not follow ${crashSignal.source}`
            )),
            5_000
          );
        })
      ]);
    } finally {
      clearTimeout(crashTimer);
      // Session/context teardown owns page-session cleanup after renderer exit.
      pageCdp = undefined;
      await browserCdp.detach().catch(() => undefined);
    }

    let remaining = [];
    for (let i = 0; i < 40; i++) {
      remaining = await manager.listTabs(session.sessionId);
      if (remaining.length === 1) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(remaining.length, 1, "crashed tab must be removed from the session registry");
    assert.equal(remaining[0].tabId, survivingTab.tabId);
    assert.equal(remaining[0].active, true, "active tab must fall back to a surviving page");

    const navigation = await manager.navigate(session.sessionId, fixtureUrl);
    assert.equal(navigation.outcome, "success", "the surviving tab must remain usable");
  } finally {
    if (session) await manager.close(session.sessionId);
    await manager.shutdown();
  }
});

test("tab churn and bounded action timeouts leave the session usable", { timeout: 120_000 }, async () => {
  const testOnlyValidator = async input => ({ ok: true, url: new URL(input) });
  const manager = new SessionManager(testOnlyValidator);
  let session;
  try {
    session = await manager.create("android");
    const original = (await manager.listTabs(session.sessionId))[0];
    assert.ok(original);

    const initialSnapshot = await manager.accessibilitySnapshot(session.sessionId);
    for (let cycle = 0; cycle < 12; cycle += 1) {
      const created = await manager.createTab(session.sessionId);
      let tabs = await manager.listTabs(session.sessionId);
      assert.equal(tabs.length, 2, `tab cycle ${cycle + 1} must register exactly one new page`);
      assert.equal(tabs.find(tab => tab.tabId === created.tabId)?.active, true);
      await manager.closeTab(session.sessionId, created.tabId);
      tabs = await manager.listTabs(session.sessionId);
      assert.equal(tabs.length, 1, `tab cycle ${cycle + 1} must release the closed page`);
      assert.equal(tabs[0].tabId, original.tabId);
      assert.equal(tabs[0].active, true, `tab cycle ${cycle + 1} must restore the surviving active page`);
    }

    await assert.rejects(
      manager.executeAction(session.sessionId, {
        type: "click_ref",
        ref_id: initialSnapshot.references[0]?.id ?? "missing-reference",
        snapshot_id: initialSnapshot.snapshotId
      }),
      /stale element reference/,
      "closing and recreating tabs must not leave an old element reference usable"
    );

    await manager.navigate(session.sessionId, fixtureUrl);
    const started = Date.now();
    const timedOut = await manager.executeAction(session.sessionId, {
      type: "wait", selector: "#never-visible", timeoutMs: 250
    });
    assert.equal(timedOut.outcome, "failed");
    assert.equal(timedOut.failureContext?.stage, "visible");
    assert.equal(timedOut.failureContext?.errorName, "TimeoutError");
    assert.ok(Date.now() - started < 5_000, "a bounded action timeout must not stall the browser session");
    assert.ok(!timedOut.error?.includes("element-that-never-exists"),
      "failure details must not echo page selectors or content");

    const recovered = await manager.executeAction(session.sessionId, { type: "wait", selector: "#result" });
    assert.equal(recovered.outcome, "success", "the session must remain usable after a timed-out action");
    assert.equal((await manager.listTabs(session.sessionId)).length, 1);
  } finally {
    if (session) await manager.close(session.sessionId);
    await manager.shutdown();
  }
});


test("navigation timeout blocks page commands until a later navigation succeeds", { timeout: 60_000 }, async () => {
  let finishSlowResponse;
  let slowResponseStarted;
  const slowStarted = new Promise(resolve => { slowResponseStarted = resolve; });
  const slowServer = createServer((req, res) => {
    if (req.url === "/slow-commit") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.write("<!doctype html><html><head><title>partially loaded");
      slowResponseStarted();
      finishSlowResponse = () => res.end("</title></head><body><button id='ready'>Ready</button></body></html>");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><head><title>Recovered</title></head><body><button id='ready'>Ready</button></body></html>");
  });
  await new Promise(resolve => slowServer.listen(0, "127.0.0.1", resolve));
  const address = slowServer.address();
  if (!address || typeof address === "string") throw new Error("slow navigation fixture failed to bind");
  const validator = async input => ({ ok: true, url: new URL(input) });
  const manager = new SessionManager(validator, undefined, undefined, 2_000);
  let session;
  try {
    session = await manager.create("android");
    const initial = await manager.navigate(session.sessionId, fixtureUrl);
    assert.equal(initial.outcome, "success");

    const timedOut = await manager.navigate(session.sessionId, `http://127.0.0.1:${address.port}/slow-commit`);
    assert.equal(timedOut.outcome, "failed");
    assert.equal(timedOut.failureContext?.errorName, "TimeoutError");
    assert.match(timedOut.error, /start a new navigation/);
    await slowStarted;

    await assert.rejects(
      manager.executeAction(session.sessionId, { type: "wait", selector: "#continue" }),
      /navigation state is uncertain/
    );
    await assert.rejects(
      manager.accessibilitySnapshot(session.sessionId),
      /navigation state is uncertain/
    );

    // Hold the first response beyond its timeout; give recovery enough time for slower CI runners.
    await new Promise(resolve => setTimeout(resolve, 2_250));
    finishSlowResponse?.();
    await new Promise(resolve => setTimeout(resolve, 150));

    await assert.rejects(
      manager.executeAction(session.sessionId, { type: "wait", selector: "#ready" }),
      /navigation state is uncertain/,
      "late DOMContentLoaded must not silently re-enable actions after a timed-out navigation"
    );

    const recovered = await manager.navigate(session.sessionId, `http://127.0.0.1:${address.port}/recovered`);
    assert.equal(recovered.outcome, "success");
    const ready = await manager.executeAction(session.sessionId, { type: "wait", selector: "#ready" });
    assert.equal(ready.outcome, "success");
  } finally {
    finishSlowResponse?.();
    if (session) await manager.close(session.sessionId);
    await manager.shutdown();
    await new Promise(resolve => slowServer.close(resolve));
  }
});


test("an externally closed BrowserContext is removed from Runtime inventory and finalized", { timeout: 120_000 }, async () => {
  const validator = async input => ({ ok: true, url: new URL(input) });
  const manager = new SessionManager(validator);
  let session;
  try {
    session = await manager.create("android");
    const context = manager.sessions.get(session.sessionId).context;
    await context.close();

    assert.equal(manager.get(session.sessionId), undefined,
      "a context closed outside SessionManager must not remain visible as a live session");
    assert.deepEqual(manager.listSessions(), []);
    let manifest;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      manifest = await manager.readArtifactManifest(session.sessionId);
      if (manifest) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(manifest, "unexpected context closure must still finalize a diagnostic archive");
    assert.equal(manifest.sessionId, session.sessionId);
    assert.equal(manifest.traceAvailable, false,
      "a trace cannot be guaranteed after the BrowserContext was externally closed");
  } finally {
    if (session) await manager.close(session.sessionId).catch(() => undefined);
    await manager.shutdown();
  }
});


test("browser process disconnection removes and finalizes every owned session", { timeout: 120_000 }, async () => {
  const validator = async input => ({ ok: true, url: new URL(input) });
  const manager = new SessionManager(validator);
  let first;
  let second;
  try {
    first = await manager.create("android");
    second = await manager.create("android");
    const browser = manager.sessions.get(first.sessionId).browser;
    assert.equal(manager.sessions.get(second.sessionId).browser, browser,
      "sessions using the same engine share one managed Browser process");

    await browser.close();
    assert.deepEqual(manager.listSessions(), [],
      "a disconnected Browser must not leave sessions in the Runtime inventory");

    for (const session of [first, second]) {
      let manifest;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        manifest = await manager.readArtifactManifest(session.sessionId);
        if (manifest) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(manifest, "each disconnected session must receive a final diagnostic archive");
      assert.equal(manifest.sessionId, session.sessionId);
      assert.equal(manifest.traceAvailable, false);
    }
  } finally {
    await manager.shutdown();
  }
});


test("active session screenshot artifacts remain bounded and manifest matches retained files", { timeout: 120_000 }, async () => {
  const validator = async input => ({ ok: true, url: new URL(input) });
  const manager = new SessionManager(validator, undefined, undefined, 30_000, 3);
  let session;
  try {
    session = await manager.create("android");
    for (let index = 0; index < 7; index += 1) {
      const event = await manager.navigate(session.sessionId, `${fixtureUrl}retained-${index}`);
      assert.equal(event.outcome, "success");
    }

    const active = manager.sessions.get(session.sessionId);
    const screenshots = (await readdir(active.artifactDirectory)).filter(name => /^step-\d+\.png$/.test(name));
    assert.equal(screenshots.length, 3, "only the configured number of screenshots may remain on disk");
    assert.equal(active.screenshots.length, 3);
    assert.deepEqual(active.events.map(event => event.screenshotAvailable), [false, false, false, false, true, true, true],
      "timeline entries must indicate when their screenshot artifact has been pruned");

    const closed = await manager.close(session.sessionId);
    assert.equal(closed.closed, true);
    const manifest = await manager.readArtifactManifest(session.sessionId);
    assert.ok(manifest);
    assert.equal(manifest.screenshots.length, 3, "the archive manifest must list only retained screenshots");
    assert.equal(manifest.events.filter(event => event.screenshotAvailable).length, 3);
  } finally {
    if (session) await manager.close(session.sessionId).catch(() => undefined);
    await manager.shutdown();
  }
});


test("trace recording stops at its operation budget while the browser session remains usable", { timeout: 120_000 }, async () => {
  const validator = async input => ({ ok: true, url: new URL(input) });
  const manager = new SessionManager(validator, undefined, undefined, 30_000, 100, 2);
  let session;
  try {
    session = await manager.create("android");
    const first = await manager.navigate(session.sessionId, fixtureUrl);
    const second = await manager.navigate(session.sessionId, `${fixtureUrl}trace-budget`);
    assert.equal(first.outcome, "success");
    assert.equal(second.outcome, "success");

    const active = manager.sessions.get(session.sessionId);
    assert.equal(active.traceRecording, false, "trace recording must stop after the configured operation budget");
    assert.equal(active.traceStored, true);
    assert.equal(active.traceTruncated, true);

    const continued = await manager.executeAction(session.sessionId, { type: "wait", selector: "#result" });
    assert.equal(continued.outcome, "success", "trace budget exhaustion must not stop browser control");
    const closed = await manager.close(session.sessionId);
    assert.equal(closed.closed, true);
    const manifest = await manager.readArtifactManifest(session.sessionId);
    assert.ok(manifest);
    assert.equal(manifest.traceAvailable, true);
    assert.equal(manifest.traceTruncated, true);
    assert.equal(manifest.events.length, 3, "timeline capture continues after Playwright trace recording stops");
    const trace = await manager.readArtifact(session.sessionId, "trace.zip");
    assert.ok(trace);
    assert.equal(trace.contentType, "application/zip");
  } finally {
    if (session) await manager.close(session.sessionId).catch(() => undefined);
    await manager.shutdown();
  }
});


test("desktop and tablet profiles use their intended engines and viewports", { timeout: 120_000 }, async () => {
  const validator = async input => ({ ok: true, url: new URL(input) });
  const manager = new SessionManager(validator);
  let desktop;
  let tablet;
  try {
    desktop = await manager.create("desktop");
    assert.equal(desktop.profile, "desktop");
    assert.equal(desktop.engine, "chromium");
    const desktopPage = manager.sessions.get(desktop.sessionId).pages.values().next().value;
    assert.deepEqual(desktopPage.viewportSize(), { width: 1440, height: 1000 });
    assert.equal(await desktopPage.evaluate(() => matchMedia("(pointer: coarse)").matches), false);

    tablet = await manager.create("ipad");
    assert.equal(tablet.profile, "ipad");
    assert.equal(tablet.engine, "webkit");
    const tabletPage = manager.sessions.get(tablet.sessionId).pages.values().next().value;
    const tabletViewport = tabletPage.viewportSize();
    assert.ok(tabletViewport.width >= 768, "iPad profile must use a tablet-width viewport");
    assert.ok(tabletViewport.height > tabletViewport.width, "iPad profile must use a portrait tablet viewport");
    assert.equal(await tabletPage.evaluate(() => matchMedia("(pointer: coarse)").matches), true);
  } finally {
    if (desktop) await manager.close(desktop.sessionId).catch(() => undefined);
    if (tablet) await manager.close(tablet.sessionId).catch(() => undefined);
    await manager.shutdown();
  }
});
