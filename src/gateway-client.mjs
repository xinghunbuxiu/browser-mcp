export function createGatewayClient({ baseUrl, fetchImpl = fetch }) {
  const origin = new URL(baseUrl);
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password
      || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Gateway URL must be an HTTP(S) origin");
  }

  async function request({ token, path, method = "GET", body }) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      throw new Error("A valid OAuth Bearer Token is required");
    }
    if (typeof path !== "string" || !path.startsWith("/api/lixh-browser/") || path.includes("..")) {
      throw new Error("Gateway path is outside the browser API");
    }
    const response = await fetchImpl(new URL(path, origin), {
      method,
      redirect: "manual",
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(35_000)
    });
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.ok) {
      const payload = contentType.includes("application/json")
        ? await response.json().catch(() => ({}))
        : {};
      const error = new Error(payload.error === "insufficient_scope"
        ? "OAuth token is missing the required permission"
        : response.status === 401 ? "OAuth token is invalid, expired or revoked"
          : response.status === 404 ? "Browser session or resource not found"
            : response.status === 429 ? "Gateway rate limit exceeded"
              : `Gateway request failed with HTTP ${response.status}`);
      error.status = response.status;
      error.oauthError = payload.error;
      throw error;
    }
    if (contentType.startsWith("image/")) {
      return { kind: "image", mimeType: contentType.split(";")[0], data: Buffer.from(await response.arrayBuffer()) };
    }
    if (!contentType.includes("application/json")) throw new Error("Gateway returned an unsupported content type");
    return { kind: "json", data: await response.json() };
  }

  async function validateToken(token) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      throw new Error("A valid OAuth Bearer Token is required");
    }
    const response = await fetchImpl(new URL("/api/oauth/validate", origin), {
      method: "GET",
      redirect: "manual",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) {
      const error = new Error(response.status === 401
        ? "OAuth token is invalid, expired, revoked or has the wrong audience"
        : `Gateway token validation failed with HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  return Object.freeze({ request, validateToken });
}
