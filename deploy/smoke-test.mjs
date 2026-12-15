const baseUrl = process.env.LIXH_SMOKE_BASE_URL ?? "http://127.0.0.1:4173";
const origin = "https://browser.test";
const commonHeaders = {
  host: "browser.test",
  origin,
  "x-forwarded-proto": "https",
  "content-type": "application/json"
};

async function waitForStack() {
  let lastError;
  for (let attempt = 0; attempt < 90; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/health`, {
        headers: { host: "browser.test" },
        signal: AbortSignal.timeout(2_000)
      });
      if (response.ok) return;
      lastError = new Error(`health returned ${response.status}`);
    } catch (error) {
      lastError = error instanceof Error && error.cause instanceof Error
        ? new Error(`${error.message}: ${error.cause.message}`)
        : error;
    }
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  throw new Error(`stack did not become healthy: ${lastError instanceof Error ? lastError.message : "unknown error"}`);
}

async function jsonRequest(path, method, cookie, body) {
  const response = await fetch(baseUrl + path, {
    signal: AbortSignal.timeout(45_000),
    method,
    headers: {
      ...commonHeaders,
      ...(cookie ? { cookie } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${method} ${path} failed (${response.status}): ${data.error ?? "no JSON error"}`);
  return data;
}

await waitForStack();
process.stdout.write("Console ingress health check passed.\\n");

const loginResponse = await fetch(baseUrl + "/api/auth/login", {
  signal: AbortSignal.timeout(10_000),
  method: "POST",
  headers: commonHeaders,
  body: JSON.stringify({
    username: process.env.LIXH_BROWSER_BOOTSTRAP_USERNAME ?? "admin",
    password: process.env.LIXH_BROWSER_BOOTSTRAP_PASSWORD
  })
});
if (!loginResponse.ok) throw new Error(`Gateway login failed: ${loginResponse.status} ${await loginResponse.text()}`);
process.stdout.write("Gateway login passed.\\n");
const setCookies = loginResponse.headers.getSetCookie?.() ?? [loginResponse.headers.get("set-cookie") ?? ""];
const sessionCookie = setCookies.map(value => value.split(";")[0]).find(value => value.startsWith("lixh_browser_console="));
if (!sessionCookie) throw new Error("Gateway did not issue the Console session cookie");

const created = await jsonRequest("/api/lixh-browser/sessions", "POST", sessionCookie, { profile: "android" });
const browserSessionId = created.session?.sessionId;
if (typeof browserSessionId !== "string") throw new Error("Browser Runtime did not create a session");
process.stdout.write("Browser session creation passed.\\n");

try {
  const navigation = await jsonRequest(
    `/api/lixh-browser/sessions/${browserSessionId}`,
    "POST",
    sessionCookie,
    { url: "https://example.com/" }
  );
  if (navigation.event?.outcome !== "success") {
    throw new Error("Browser Runtime navigation did not succeed");
  }

  process.stdout.write("Browser navigation through egress proxy passed.\\n");

  const tabs = await jsonRequest(
    `/api/lixh-browser/sessions/${browserSessionId}/tabs`,
    "GET",
    sessionCookie
  );
  if (!Array.isArray(tabs.tabs) || tabs.tabs.length < 1 || !tabs.tabs[0].url.startsWith("https://example.com")) {
    throw new Error("Gateway did not return the navigated browser tab");
  }

  process.stdout.write("Browser tab query passed.\\n");

  const screenshot = await fetch(
    `${baseUrl}/api/lixh-browser/sessions/${browserSessionId}/screenshot`,
    { headers: { host: "browser.test", cookie: sessionCookie }, signal: AbortSignal.timeout(15_000) }
  );
  if (!screenshot.ok || !screenshot.headers.get("content-type")?.startsWith("image/jpeg")) {
    throw new Error(`Browser screenshot request failed: ${screenshot.status}`);
  }
  const image = await screenshot.arrayBuffer();
  if (image.byteLength < 100) throw new Error("Browser screenshot is unexpectedly empty");

  process.stdout.write("Compose E2E passed: login -> Gateway -> Browser Runtime -> HTTPS egress -> screenshot.\n");
} finally {
  await jsonRequest(
    `/api/lixh-browser/sessions/${browserSessionId}/close`,
    "POST",
    sessionCookie
  ).catch(() => undefined);
}
