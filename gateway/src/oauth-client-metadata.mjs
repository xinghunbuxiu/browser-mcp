const clientMetadataPath = /^\/oauth\/(?:[A-Za-z0-9_-]{1,128}\/)?client\.json$/;
const hostnamePattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const maximumDocumentBytes = 16 * 1024;
const fetchTimeoutMilliseconds = 5_000;

function parseAllowedHosts(values) {
  const hosts = new Set();
  for (const entry of values ?? []) {
    const host = String(entry).trim().toLowerCase();
    if (!host) continue;
    if (!hostnamePattern.test(host)) throw new Error("Invalid CIMD hostname allowlist entry");
    hosts.add(host);
  }
  return hosts;
}

function parseClientId(value, allowedHosts) {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  // ChatGPT may append this explicit negotiation hint to select public-client
  // authentication. Accept only this exact query; arbitrary query parameters
  // remain forbidden.
  const publicClientOverride = url.search === "?token_endpoint_auth_method=none";
  if (url.protocol !== "https:" || url.username || url.password || url.port
      || (url.search && !publicClientOverride) || url.hash
      || !allowedHosts.has(url.hostname.toLowerCase())
      || !clientMetadataPath.test(url.pathname)) return null;
  return url;
}

async function readBoundedBody(response) {
  if (!response.body) throw new Error("invalid_client");
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximumDocumentBytes) {
      await reader.cancel();
      throw new Error("invalid_client");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function validateMetadata(clientId, metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)
      || metadata.client_id !== clientId
      || typeof metadata.client_name !== "string" || !metadata.client_name.trim()
      || !Array.isArray(metadata.redirect_uris) || metadata.redirect_uris.length === 0
      || metadata.redirect_uris.length > 20
      || metadata.redirect_uris.some(uri => typeof uri !== "string" || uri.length > 2048)
      || !Array.isArray(metadata.grant_types)
      || !metadata.grant_types.includes("authorization_code")
      || !metadata.grant_types.includes("refresh_token")
      || !Array.isArray(metadata.response_types) || !metadata.response_types.includes("code")
      || !(metadata.token_endpoint_auth_method === "none"
        || (Array.isArray(metadata.token_endpoint_auth_methods_supported)
          && metadata.token_endpoint_auth_methods_supported.includes("none")))) {
    throw new Error("invalid_client");
  }
  return Object.freeze({
    clientId,
    clientName: metadata.client_name.trim(),
    redirectUris: [...metadata.redirect_uris]
  });
}

export function createCimdClientResolver({ allowedHosts = [], fetchImpl = fetch } = {}) {
  const hosts = parseAllowedHosts(allowedHosts);
  return Object.freeze({
    enabled: hosts.size > 0,
    isSupportedClientId(value) {
      return parseClientId(value, hosts) !== null;
    },
    async resolve(clientId) {
      const url = parseClientId(clientId, hosts);
      if (!url) throw new Error("invalid_client");
      let response;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          headers: { accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(fetchTimeoutMilliseconds)
        });
      } catch {
        throw new Error("invalid_client");
      }
      if (!response.ok || !response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
        throw new Error("invalid_client");
      }
      let metadata;
      try {
        metadata = JSON.parse(await readBoundedBody(response));
      } catch {
        throw new Error("invalid_client");
      }
      return validateMetadata(clientId, metadata);
    }
  });
}
