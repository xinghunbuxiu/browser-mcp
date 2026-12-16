import { createServer as createHttpServer } from "node:http";
import { createSocket } from "node:dgram";

const hostname = "rebind.lixh.test";
let phase = "public";
let aQueries = 0;

const dns = createSocket("udp4");
dns.on("message", (query, remote) => {
  if (query.length < 17) return;
  let offset = 12;
  const labels = [];
  while (offset < query.length && query[offset] !== 0) {
    const size = query[offset++];
    if (size > 63 || offset + size > query.length) return;
    labels.push(query.toString("ascii", offset, offset + size));
    offset += size;
  }
  if (offset + 5 > query.length) return;
  offset += 1;
  const type = query.readUInt16BE(offset);
  const questionEnd = offset + 4;
  const matches = labels.join(".").toLowerCase() === hostname && type === 1;
  if (matches) aQueries += 1;

  const answer = matches
    ? Buffer.from(phase === "public" ? [1, 1, 1, 1] : [127, 0, 0, 1])
    : null;
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  header.writeUInt16BE(0x8180, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answer ? 1 : 0, 6);
  const question = query.subarray(12, questionEnd);
  const records = answer
    ? Buffer.concat([
        Buffer.from([0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01]),
        Buffer.from([0x00, 0x00, 0x00, 0x00]),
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

process.stdout.write(`DNS rebinding test resolver ready for ${hostname}; initial phase=public\n`);
