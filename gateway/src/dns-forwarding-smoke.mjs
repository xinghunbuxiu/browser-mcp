import { createSocket } from "node:dgram";
import { randomBytes } from "node:crypto";

const hostname = "chatgpt.com";
const server = process.env.LIXH_DNS_TEST_SERVER ?? "172.30.0.53";
const id = randomBytes(2).readUInt16BE(0);
const labels = hostname.split(".").flatMap(label => [Buffer.from([label.length]), Buffer.from(label)]);
const question = Buffer.concat([
  Buffer.from([0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
  ...labels,
  Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01])
]);
const packet = Buffer.alloc(12 + question.length);
packet.writeUInt16BE(id, 0);
packet.writeUInt16BE(0x0100, 2);
packet.writeUInt16BE(1, 4);
question.copy(packet, 12);

const socket = createSocket("udp4");
const timeout = setTimeout(() => {
  socket.close();
  throw new Error(`DNS forwarding timed out for ${hostname} via ${server}`);
}, 7000);
socket.on("error", error => {
  clearTimeout(timeout);
  socket.close();
  throw error;
});
socket.on("message", response => {
  clearTimeout(timeout);
  socket.close();
  if (response.length < 12 || response.readUInt16BE(0) !== id ||
      (response.readUInt16BE(2) & 0x8000) === 0) {
    throw new Error("DNS forwarding returned an invalid response");
  }
  const rcode = response.readUInt16BE(2) & 0x000f;
  const answers = response.readUInt16BE(6);
  if (rcode !== 0 || answers < 1) {
    throw new Error(`DNS forwarding failed: rcode=${rcode}, answers=${answers}`);
  }
  process.stdout.write(`DNS forwarding passed: ${hostname}, answers=${answers}, upstream=${server}.\n`);
});
socket.send(packet, 53, server, error => {
  if (error) {
    clearTimeout(timeout);
    socket.close();
    throw error;
  }
});
