import { createServer as createHttpServer } from "node:http";
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { randomInt } from "node:crypto";

const hostname = "rebind.lixh.test";
const upstream = readFileSync("/etc/resolv.conf", "utf8")
  .match(/^nameserver\s+(\S+)/m)?.[1] ?? "127.0.0.11";
let phase = "public";
let aQueries = 0;
const pending = new Map();

const dns = createSocket("udp4");
dns.on("message", (packet, remote) => {
  if (packet.length < 12) return;

  // Responses for forwarded queries return through this same socket.
  if ((packet.readUInt16BE(2) & 0x8000) !== 0) {
    const forwarded = pending.get(packet.readUInt16BE(0));
    if (!forwarded) return;
    pending.delete(packet.readUInt16BE(0));
    clearTimeout(forwarded.timeout);
    packet.writeUInt16BE(forwarded.originalId, 0);
    dns.send(packet, forwarded.remote.port, forwarded.remote.address);
    return;
  }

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
  const isTestHost = labels.join(".").toLowerCase() === hostname;

  if (!isTestHost) {
    let id;
    do { id = randomInt(1, 65536); } while (pending.has(id));
    const forwarded = Buffer.from(packet);
    const originalId = packet.readUInt16BE(0);
    forwarded.writeUInt16BE(id, 0);
    const timeout = setTimeout(() => pending.delete(id), 5000);
    pending.set(id, { originalId, remote, timeout });
    dns.send(forwarded, 53, upstream);
    return;
  }

  const matchesA = type === 1;
  if (matchesA) aQueries += 1;
  const answer = matchesA
    ? Buffer.from(phase === "public" ? [1, 1, 1, 1] : [127, 0, 0, 1])
    : null;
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
    response.end(JSON.stringify({ hostname, phase, aQueries }));
    return;
  }
  response.writeHead(404).end();
}).listen(8053, "0.0.0.0");

process.stdout.write(`DNS rebinding resolver ready for ${hostname}; upstream=${upstream}; initial phase=public\n`);
