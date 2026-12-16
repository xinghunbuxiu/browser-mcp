import assert from "node:assert/strict";
import { request } from "node:http";

const proxyUrl = new URL(process.env.LIXH_BROWSER_GATEWAY_EGRESS_PROXY ?? "http://egress-proxy:3128");
const resolverUrl = process.env.LIXH_DNS_REBIND_RESOLVER_URL ?? "http://dns-rebind-resolver:8053";
const authority = "rebind.lixh.test:443";

function connectStatus() {
  return new Promise((resolve, reject) => {
    const req = request({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port || 3128),
      method: "CONNECT",
      path: authority,
      timeout: 8000
    });
    req.once("connect", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    req.once("response", response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.once("timeout", () => req.destroy(new Error("DNS rebinding proxy CONNECT timed out")));
    req.once("error", reject);
    req.end();
  });
}

async function resolverStats() {
  const response = await fetch(`${resolverUrl}/stats`);
  assert.equal(response.status, 200, "test resolver stats endpoint must be reachable");
  return response.json();
}

const initial = await resolverStats();
assert.equal(initial.phase, "public");
const firstStatus = await connectStatus();
assert.equal(firstStatus, 200, `public DNS answer must be connectable; received ${firstStatus}`);
const afterPublic = await resolverStats();
assert.ok(afterPublic.aQueries >= 1, "Squid must resolve the controlled hostname");

const flip = await fetch(`${resolverUrl}/phase/private`, { method: "POST" });
assert.equal(flip.status, 204);
await new Promise(resolve => setTimeout(resolve, 2500));

const secondStatus = await connectStatus();
assert.equal(secondStatus, 403,
  `Squid must deny the same hostname after it rebinds to loopback; received ${secondStatus}`);
const afterPrivate = await resolverStats();
assert.ok(afterPrivate.aQueries > afterPublic.aQueries,
  "Squid must perform a fresh DNS lookup after the positive DNS TTL expires");
assert.equal(afterPrivate.phase, "private");

process.stdout.write(
  `DNS rebinding protection passed: public CONNECT=${firstStatus}, rebound loopback CONNECT=${secondStatus}, DNS A queries ${afterPublic.aQueries}->${afterPrivate.aQueries}.\n`
);
