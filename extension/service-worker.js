const DEFAULTS = { gatewayUrl: "", deviceCredential: "", connected: false };
let activeSocket = null;
let connectInFlight = null;
let heartbeatAlarmCreated = false;
let taskQueue = Promise.resolve();

async function settings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) };
}

function scheduleReconnect() {
  chrome.alarms.create("lixh-browser-reconnect", { delayInMinutes: 0.5 });
}

async function acknowledge(socket, taskId, status, tabId = null) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "ack", taskId, status, tabId }));
  }
}

async function rememberTask(taskId, record) {
  const { processedTasks = {} } = await chrome.storage.local.get("processedTasks");
  processedTasks[taskId] = { ...record, updatedAt: Date.now() };
  const entries = Object.entries(processedTasks).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  await chrome.storage.local.set({ processedTasks: Object.fromEntries(entries.slice(0, 100)) });
}

async function handleOpenUrl(socket, message) {
  const taskId = message.taskId;
  if (typeof taskId !== "string" || !/^[0-9a-f-]{36}$/i.test(taskId)) return;

  const { processedTasks = {} } = await chrome.storage.local.get("processedTasks");
  const previous = processedTasks[taskId];
  if (previous?.status === "opened") {
    await acknowledge(socket, taskId, "opened", previous.tabId ?? null);
    return;
  }
  if (previous?.status === "failed" || previous?.status === "rejected") {
    await acknowledge(socket, taskId, previous.status);
    return;
  }
  if (previous?.status === "opening") {
    // The first handler owns this task. Never create a second tab for a duplicate delivery.
    return;
  }

  const expiresAt = Date.parse(message.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    await rememberTask(taskId, { status: "rejected" });
    await acknowledge(socket, taskId, "rejected");
    return;
  }

  let target;
  try {
    target = new URL(message.url);
    if (target.protocol !== "https:" || target.username || target.password || target.port) {
      throw new Error("invalid URL");
    }
  } catch {
    await rememberTask(taskId, { status: "rejected" });
    await acknowledge(socket, taskId, "rejected");
    return;
  }

  await rememberTask(taskId, { status: "opening" });
  try {
    const tab = await chrome.tabs.create({ url: target.href, active: false });
    await rememberTask(taskId, { status: "opened", tabId: tab?.id ?? null });
    await acknowledge(socket, taskId, "opened", tab?.id ?? null);
  } catch {
    await rememberTask(taskId, { status: "failed" });
    await acknowledge(socket, taskId, "failed");
  }
}

async function connectOnce() {
  const config = await settings();
  if (!config.gatewayUrl || !config.deviceCredential) return;
  let gateway;
  try { gateway = new URL(config.gatewayUrl); } catch { return; }
  if (gateway.protocol !== "https:") return;
  const permission = await chrome.permissions.contains({ origins: [gateway.origin + "/*"] });
  if (!permission) {
    await chrome.storage.local.set({ connected: false, connectionError: "请重新授权扩展连接 Gateway" });
    return;
  }
  if (activeSocket && [WebSocket.CONNECTING, WebSocket.OPEN].includes(activeSocket.readyState)) return;

  const ticketResponse = await fetch(gateway.origin + "/api/browser-extension/connect-ticket", {
    method: "POST", headers: { authorization: "Bearer " + config.deviceCredential }
  });
  if (!ticketResponse.ok) {
    await chrome.storage.local.set({
      connected: false,
      connectionError: ticketResponse.status === 401 ? "设备凭证无效或已撤销，请重新绑定" : "Gateway 暂时不可用，正在重试"
    });
    if (ticketResponse.status !== 401) scheduleReconnect();
    return;
  }

  const { ticket } = await ticketResponse.json();
  if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{40,128}$/.test(ticket)) {
    throw new Error("Gateway returned an invalid connection ticket");
  }
  const socket = new WebSocket(
    gateway.origin.replace(/^https:/, "wss:") + "/api/browser-extension/connect",
    ["lixh-browser-v1", "lixh-ticket." + ticket]
  );
  activeSocket = socket;
  socket.addEventListener("open", () => {
    void chrome.storage.local.set({ connected: true, connectionError: "" });
  });
  socket.addEventListener("close", () => {
    if (activeSocket === socket) activeSocket = null;
    void chrome.storage.local.set({ connected: false });
    scheduleReconnect();
  });
  socket.addEventListener("error", () => socket.close());
  socket.addEventListener("message", event => {
    let message;
    try { message = JSON.parse(event.data); } catch { socket.close(1008, "invalid message"); return; }
    if (message.type === "connected" && !heartbeatAlarmCreated) {
      chrome.alarms.create("lixh-browser-heartbeat", { periodInMinutes: 0.5 });
      heartbeatAlarmCreated = true;
    }
    if (message.type === "open_url") {
      taskQueue = taskQueue
        .then(() => handleOpenUrl(socket, message))
        .catch(() => acknowledge(socket, message.taskId, "failed"));
    }
  });
}

function connect() {
  if (connectInFlight) return connectInFlight;
  connectInFlight = connectOnce()
    .catch(async () => {
      await chrome.storage.local.set({ connected: false, connectionError: "连接中断，正在重试" });
      scheduleReconnect();
    })
    .finally(() => { connectInFlight = null; });
  return connectInFlight;
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === "lixh-browser-heartbeat" && activeSocket?.readyState === WebSocket.OPEN) {
    activeSocket.send(JSON.stringify({ type: "ping" }));
  } else if (alarm.name === "lixh-browser-reconnect") {
    void connect();
  }
});
chrome.runtime.onMessage.addListener(message => {
  if (message?.type === "connect") void connect();
});
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());
chrome.storage.onChanged.addListener(changes => {
  if (changes.gatewayUrl || changes.deviceCredential) void connect();
});
