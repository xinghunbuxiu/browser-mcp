import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export type SafeUrlResult = { ok: true; url: URL } | { ok: false; reason: string };

const blockedHostSuffixes = [
  ".localhost", ".local", ".internal", ".test", ".invalid", ".example",
  ".lan", ".home", ".corp", ".arpa"
];
const blockedHostnames = new Set([
  "localhost", "metadata.google.internal", "metadata", "home.arpa"
]);

function isPublicAddress(address: string): boolean {
  try {
    const parsed = ipaddr.process(address);
    return parsed.range() === "unicast";
  } catch {
    return false;
  }
}

/**
 * Performs syntax and IP-literal checks only. Hostname DNS resolution is
 * deliberately delegated to the enforced egress proxy: the worker has no
 * direct DNS/Internet egress in production. Squid resolves the hostname and
 * evaluates destination-IP ACLs on the same outbound connection path.
 */
export async function validateExternalUrl(input: string): Promise<SafeUrlResult> {
  if (typeof input !== "string" || input.length < 8 || input.length > 2048) {
    return { ok: false, reason: "URL length is invalid" };
  }

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: "URL is invalid" };
  }

  if (url.protocol !== "https:") return { ok: false, reason: "only HTTPS destinations are allowed" };
  if (url.username || url.password) return { ok: false, reason: "URL credentials are not allowed" };
  if (url.port && url.port !== "443") return { ok: false, reason: "non-standard ports are not allowed" };

  const serializedHostname = url.hostname.toLowerCase().replace(/\.$/, "");
  const hostname = serializedHostname.startsWith("[") && serializedHostname.endsWith("]")
    ? serializedHostname.slice(1, -1)
    : serializedHostname;
  if (!hostname || blockedHostnames.has(hostname) ||
      blockedHostSuffixes.some(suffix => hostname.endsWith(suffix))) {
    return { ok: false, reason: "local or reserved hostnames are not allowed" };
  }

  if (isIP(hostname)) {
    if (!isPublicAddress(hostname)) return { ok: false, reason: "non-public IP destinations are not allowed" };
    return { ok: true, url };
  }

  // Reject single-label names so resolver search paths cannot target internal hosts.
  if (!hostname.includes(".")) {
    return { ok: false, reason: "single-label hostnames are not allowed" };
  }

  return { ok: true, url };
}
