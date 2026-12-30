const DEFAULTS = { gatewayUrl: "", deviceCredential: "", connected: false };

async function settings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) };
}

async function connect() {
  const config = await settings();
  if (!config.gatewayUrl || !config.deviceCredential) return;
  let gateway;
  try { gateway = new URL(config.gatewayUrl); } catch { return; }
  if (gateway.protocol !== "https:") return;
  const permission = await chrome.permissions.contains({ origins: [gateway.origin + "/*"] });
  if (!permission) return;
  const ticketResponse = await fetch(gateway.origin + "/api/browser-extension/connect-ticket", {
    method: "POST",
    headers: { authorization: "Bearer " + config.deviceCredential }
  });
  if (!ticketResponse.ok) {
    await chrome.storage.local.set({ connected: false });
    return;
  }
  const { ticket } = await ticketResponse.json();
  const socket = new WebSocket(
    gateway.origin.replace(/^https:/, "wss:") + "/api/browser-extension/connect",
    ["lixh-browser-v1", "lixh-ticket." + ticket]
  );
  socket.addEventListener("open", () => chrome.storage.local.set({ connected: true }));
  socket.addEventListener("close", () => {
    chrome.storage.local.set({ connected: false });
    setTimeout(() => void connect(), 5000);
  });
  socket.addEventListener("error", () => socket.close());
  socket.addEventListener("message", event => {
    let message;
    try { message = JSON.parse(event.data); } catch { socket.close(); return; }
    if (message.type === "connected") {
      chrome.alarms.create("lixh-browser-heartbeat", { periodInMinutes: 0.4 });
    }
    if (message.type === "open_url") {
      try {
        const target = new URL(message.url);
        if (target.protocol !== "https:") throw new Error("invalid URL");
        chrome.tabs.create({ url: target.href, active: false }, tab => {
          socket.send(JSON.stringify({ type: "ack", taskId: message.taskId, status: chrome.runtime.lastError ? "failed" : "opened", tabId: tab?.id ?? null }));
        });
      } catch {
        socket.send(JSON.stringify({ type: "ack", taskId: message.taskId, status: "rejected" }));
      }
    }
  });
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === "lixh-browser-heartbeat" && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "ping" }));
    }
  });
}

chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());
chrome.storage.onChanged.addListener(changes => {
  if (changes.gatewayUrl || changes.deviceCredential) void connect();
});
