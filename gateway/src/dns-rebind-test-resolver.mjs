import { createServer as createHttpServer } from "node:http";
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";

const hostname = "rebind.lixh.test";
const upstream = readFileSync("/etc/resolv.conf", "utf8")
  .match(/^nameserver\s+(\S+)/m)?.[1] ?? "127.0.0.11";
let phase = "public";
let aQueries = 0;
let forwardedQueries = 0;
let forwardedResponses = 0;
let forwardFailures = 0;
const dns = createSocket("udp4");

function sendServFail(packet, remote) {
  if (packet.length < 12) return;
  const response = Buffer.from(packet);
  const flags = response.readUInt16BE(2);
  response.writeUInt16BE(((flags | 0x8000 | 0x0080) & 0xfffe) | 0x0002, 2);
  response.writeUInt16BE(0, 6);
  response.writeUInt16BE(0, 8);
  response.writeUInt16BE(0, 10);
  dns.send(response, remote.port, remote.address);
}

function forwardQuery(packet, remote) {
  const upstreamSocket = createSocket("udp4");
  let settled = false;
  const finish = callback => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    upstreamSocket.close();
    callback();
  };
  const timeout = setTimeout(() => {
    forwardFailures += 1;
    process.stderr.write(`DNS upstream timeout: server=${upstream}\n`);
    finish(() => sendServFail(packet, remote));
  }, 5000);

  upstreamSocket.on("message", response => {
    if (response.length < 12 ||
        response.readUInt16BE(0) !== packet.readUInt16BE(0) ||
        (response.readUInt16BE(2) & 0x8000) === 0) return;
    forwardedResponses += 1;
    const rcode = response.readUInt16BE(2) & 0x000f;
    if (rcode !== 0) process.stderr.write(`DNS upstream returned rcode=${rcode} from ${upstream}\\n`);
    finish(() => dns.send(response, remote.port, remote.address));
  });
  upstreamSocket.on("error", error => {
    forwardFailures += 1;
    process.stderr.write(`DNS upstream socket error: ${error.message}\n`);
    finish(() => sendServFail(packet, remote));
  });
  upstreamSocket.connect(53, upstream, () => {
    forwardedQueries += 1;
    upstreamSocket.send(packet, error => {
      if (!error) return;
      forwardFailures += 1;
      process.stderr.write(`DNS upstream send error: ${error.message}\n`);
      finish(() => sendServFail(packet, remote));
    });
  });
}

dns.on("message", (packet, remote) => {
  if (packet.length < 12 || (packet.readUInt16BE(2) & 0x8000) !== 0) return;
  let offset = 12;
  const labels = [];
  while (offset < packet.length && packet[offset] !== 0) {
    const size = packet[offset++];
    if (size > 63 || offset + size > packet.length) return;
    labels.push(packet.toString("ascii", offset, offset + size));
    offset += size;
  }
  if (offset + 5 > packet.length) return;
  offset += 1;
  const type = packet.readUInt16BE(offset);
  const questionEnd = offset + 4;
  if (labels.join(".").toLowerCase() !== hostname) {
    forwardQuery(packet, remote);
    return;
  }

  const answer = type === 1
    ? Buffer.from(phase === "public" ? [1, 1, 1, 1] : [127, 0, 0, 1])
    : null;
  if (type === 1) aQueries += 1;
  const header = Buffer.alloc(12);
  packet.copy(header, 0, 0, 2);
  header.writeUInt16BE(0x8180, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answer ? 1 : 0, 6);
  const question = packet.subarray(12, questionEnd);
  const records = answer
    ? Buffer.concat([
        Buffer.from([0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01]),
        Buffer.from([0x00, 0x00, 0x00, 0x01]),
        Buffer.from([0x00, 0x04]),
        answer
      ])
    : Buffer.alloc(0);
  dns.send(Buffer.concat([header, question, records]), remote.port, remote.address);
});
dns.bind(53, "0.0.0.0");

createHttpServer((request, response) => {
  if (request.method === "POST" && request.url === "/phase/private") {
    phase = "private";
    response.writeHead(204).end();
    return;
  }
  if (request.method === "GET" && request.url === "/stats") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ hostname, phase, aQueries, forwardedQueries, forwardedResponses, forwardFailures }));
    return;
  }
  response.writeHead(404).end();
}).listen(8053, "0.0.0.0");

process.stdout.write(`DNS rebinding resolver ready for ${hostname}; upstream=${upstream}; initial phase=public\n`);
