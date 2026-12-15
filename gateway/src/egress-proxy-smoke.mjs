import assert from "node:assert/strict";
import { request } from "node:http";

const proxyHost = process.env.LIXH_BROWSER_GATEWAY_EGRESS_PROXY
  ? new URL(process.env.LIXH_BROWSER_GATEWAY_EGRESS_PROXY).hostname
  : "egress-proxy";
const proxyPort = process.env.LIXH_BROWSER_GATEWAY_EGRESS_PROXY
  ? Number(new URL(process.env.LIXH_BROWSER_GATEWAY_EGRESS_PROXY).port || 3128)
  : 3128;

function connectStatus(authority) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      timeout: 5000
    });
    req.once("connect", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    req.once("response", response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.once("timeout", () => req.destroy(new Error("proxy CONNECT timed out")));
    req.once("error", reject);
    req.end();
  });
}

const blockedAuthorities = [
  "0.0.0.0:443",
  "10.0.0.1:443",
  "127.0.0.1:443",
  "169.254.169.254:443",
  "172.16.0.1:443",
  "192.168.1.1:443",
  "100.64.0.1:443",
  "[::]:443",
  "[::1]:443",
  "[::ffff:127.0.0.1]:443",
  "[fc00::1]:443",
  "[fe80::1]:443",
  "[fec0::1]:443"
];

for (const authority of blockedAuthorities) {
  const status = await connectStatus(authority);
  assert.equal(status, 403, `Egress Proxy must deny ${authority}, received ${status}`);
  process.stdout.write(`blocked ${authority}\n`);
}
process.stdout.write("Egress Proxy special-use destination checks passed.\n");
