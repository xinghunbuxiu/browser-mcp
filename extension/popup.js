const gatewayInput = document.querySelector("#gateway");
const challengeInput = document.querySelector("#challenge");
const status = document.querySelector("#status");
const pairButton = document.querySelector("#pair");

async function renderStatus() {
  const saved = await chrome.storage.local.get(["deviceCredential", "connected", "connectionError"]);
  if (!saved.deviceCredential) status.textContent = "尚未绑定";
  else if (saved.connectionError) status.textContent = saved.connectionError;
  else status.textContent = saved.connected ? "已连接到 Gateway" : "已绑定，正在连接后台。";
}

async function load() {
  const saved = await chrome.storage.local.get(["gatewayUrl"]);
  gatewayInput.value = saved.gatewayUrl || "";
  await renderStatus();
}

chrome.storage.onChanged.addListener(changes => {
  if (changes.connected || changes.connectionError || changes.deviceCredential) {
    void renderStatus();
  }
});

pairButton.addEventListener("click", async () => {
  pairButton.disabled = true;
  status.textContent = "正在绑定…";
  try {
    const gateway = new URL(gatewayInput.value.trim());
    if (gateway.protocol !== "https:" || gateway.username || gateway.password || gateway.pathname !== "/" || gateway.search || gateway.hash) {
      throw new Error("请输入不带路径的 HTTPS Gateway 地址");
    }
    const granted = await chrome.permissions.request({ origins: [gateway.origin + "/*"] });
    if (!granted) throw new Error("需要允许扩展连接此 Gateway");
    const challenge = challengeInput.value.trim();
    if (!/^[A-Za-z0-9_-]{40,128}$/.test(challenge)) throw new Error("绑定挑战格式不正确");
    const credential = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
    const response = await fetch(gateway.origin + "/api/browser-extension/enrollments/complete", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge, browserFamily: navigator.userAgent.includes("Edg/") ? "edge" : "chrome", extensionVersion: chrome.runtime.getManifest().version, credential })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "绑定失败");
    await chrome.storage.local.set({ gatewayUrl: gateway.origin, deviceCredential: credential, connected: false, connectionError: "" });
    status.textContent = "设备绑定成功，正在连接后台。";
    challengeInput.value = "";
    await chrome.runtime.sendMessage({ type: "connect" }).catch(() => undefined);
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "绑定失败";
  } finally { pairButton.disabled = false; }
});
void load();
