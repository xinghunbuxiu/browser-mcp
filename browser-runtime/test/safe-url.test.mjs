import assert from "node:assert/strict";
import { test } from "node:test";
import { validateExternalUrl } from "../dist/safe-url.js";

test("rejects non-HTTPS and credential-bearing URLs", async () => {
  assert.equal((await validateExternalUrl("http://example.com")).ok, false);
  assert.equal((await validateExternalUrl("https://user:pass@example.com")).ok, false);
});

test("rejects loopback, private, link-local and metadata destinations", async () => {
  for (const address of [
    "https://127.0.0.1/",
    "https://10.0.0.1/",
    "https://172.16.0.1/",
    "https://192.168.1.1/",
    "https://169.254.169.254/",
    "https://[::1]/",
    "https://[fc00::1]/",
    "https://[fe80::1]/",
    "https://localhost/",
    "https://metadata.google.internal/",
    "https://intranet/",
    "https://router.home.arpa/"
  ]) {
    assert.equal((await validateExternalUrl(address)).ok, false, address);
  }
});

test("rejects non-standard ports and reserved suffixes", async () => {
  assert.equal((await validateExternalUrl("https://example.com:8443/")).ok, false);
  for (const address of [
    "https://service.internal/",
    "https://site.test/",
    "https://private.lan/",
    "https://host.example/"
  ]) {
    assert.equal((await validateExternalUrl(address)).ok, false, address);
  }
});

test("accepts public HTTPS hostnames without resolving DNS in the worker", async () => {
  const result = await validateExternalUrl("https://example.com/");
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  if (result.ok) assert.equal(result.url.hostname, "example.com");
});

test("accepts public IP literals and rejects non-public IPv6 literals", async () => {
  assert.equal((await validateExternalUrl("https://8.8.8.8/")).ok, true);
  assert.equal((await validateExternalUrl("https://[2606:4700:4700::1111]/")).ok, true);
  assert.equal((await validateExternalUrl("https://[::ffff:127.0.0.1]/")).ok, false);
});
