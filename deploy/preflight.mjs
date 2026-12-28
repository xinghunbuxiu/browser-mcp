#!/usr/bin/env node
import { readFile, stat } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const composeCheck = args.includes("--compose");
let envPath = resolve(repoRoot, "deploy/.env");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--env-file") {
    if (!args[i + 1]) fail("--env-file requires a path");
    envPath = resolve(args[++i]);
  } else if (args[i] !== "--compose") {
    fail(`Unknown argument: ${args[i]}`);
  }
}

function fail(message) {
  console.error(`FAIL  ${message}`);
  process.exitCode = 1;
}
function pass(message) {
  console.log(`PASS  ${message}`);
}
function parseEnv(source) {
  const values = new Map();
  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) {
      fail(`Invalid .env syntax on line ${index + 1}`);
      continue;
    }
    const [, key] = match;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    if (values.has(key)) fail(`Duplicate setting: ${key}`);
    values.set(key, value);
  }
  return values;
}
function required(env, key) {
  const value = env.get(key)?.trim();
  if (!value) {
    fail(`Missing ${key}`);
    return "";
  }
  if (/replace[-_ ]with|change[-_ ]me|your[-_ ]|example\.com|placeholder|^todo$/i.test(value)) {
    fail(`${key} still contains an example/placeholder value`);
  }
  return value;
}
function parseHttps(value, key, expectedPath) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        url.pathname !== expectedPath || !url.hostname.includes(".")) {
      fail(`${key} must be a canonical public HTTPS URL with path ${expectedPath || "/"}`);
      return null;
    }
    return url;
  } catch {
    fail(`${key} is not a valid URL`);
    return null;
  }
}

let source;
try {
  source = await readFile(envPath, "utf8");
} catch {
  fail(`Cannot read ${envPath}; copy deploy/.env.example to deploy/.env and configure it`);
  process.exit(1);
}
const env = parseEnv(source);
const database = required(env, "LIXH_BROWSER_DATABASE_PASSWORD");
const worker = required(env, "LIXH_BROWSER_WORKER_TOKEN");
const bootstrap = required(env, "LIXH_BROWSER_BOOTSTRAP_PASSWORD");
required(env, "LIXH_BROWSER_BOOTSTRAP_USERNAME");

if (database && !/^[a-f0-9]{64}$/i.test(database)) fail("LIXH_BROWSER_DATABASE_PASSWORD must be 64 hexadecimal characters (openssl rand -hex 32)");
if (worker && worker.length < 32) fail("LIXH_BROWSER_WORKER_TOKEN must contain at least 32 characters");
if (bootstrap && bootstrap.length < 12) fail("LIXH_BROWSER_BOOTSTRAP_PASSWORD must contain at least 12 characters");
const profileKey = env.get("LIXH_BROWSER_PROFILE_ENCRYPTION_KEY")?.trim() ?? "";
if (profileKey && !/^[a-f0-9]{64}$/i.test(profileKey)) fail("LIXH_BROWSER_PROFILE_ENCRYPTION_KEY must be 64 hexadecimal characters (openssl rand -hex 32)");
const promotionUrl = env.get("LIXH_BROWSER_PROMOTION_URL")?.trim() ?? "";
if (promotionUrl) {
  try {
    const parsedPromotion = new URL(promotionUrl);
    if (parsedPromotion.protocol !== "https:" || parsedPromotion.username || parsedPromotion.password || !parsedPromotion.hostname.includes(".")) {
      fail("LIXH_BROWSER_PROMOTION_URL must be a public HTTPS URL without embedded credentials");
    }
  } catch { fail("LIXH_BROWSER_PROMOTION_URL is not a valid URL"); }
}
if (profileKey && [database, worker, bootstrap].includes(profileKey)) fail("Profile encryption key must be independent from database, Worker and bootstrap secrets");
if (new Set([database, worker, bootstrap].filter(Boolean)).size !== [database, worker, bootstrap].filter(Boolean).length) {
  fail("Database, Worker and bootstrap secrets must be independent (all different)");
}
if (database && worker && database === worker) fail("Database and Worker secrets must differ");

const consoleOrigin = parseHttps(required(env, "LIXH_BROWSER_CONSOLE_ORIGIN"), "LIXH_BROWSER_CONSOLE_ORIGIN", "/");
const issuer = parseHttps(required(env, "LIXH_BROWSER_OAUTH_ISSUER"), "LIXH_BROWSER_OAUTH_ISSUER", "/");
const audience = parseHttps(required(env, "LIXH_BROWSER_RESOURCE_AUDIENCE"), "LIXH_BROWSER_RESOURCE_AUDIENCE", "/mcp");
if (consoleOrigin && issuer && consoleOrigin.origin !== issuer.origin) fail("Console Origin and OAuth Issuer must be identical");
if (consoleOrigin && audience && audience.origin !== consoleOrigin.origin) fail("MCP Resource URI must use the Console Origin hostname and scheme");
if (audience && audience.pathname !== "/mcp") fail("MCP Resource URI path must be exactly /mcp");

try {
  const info = await stat(envPath);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    fail(`${envPath} permissions are too broad; run chmod 600 ${envPath}`);
  } else {
    pass("environment file permissions are restricted");
  }
} catch {
  fail("could not inspect environment file permissions");
}

if (composeCheck) {
  try {
    const rendered = execFileSync("docker", ["compose", "-f", "deploy/compose.yaml", "--env-file", envPath, "config", "--format", "json"], {
      cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
    });
    const config = JSON.parse(rendered);
    const published = [];
    for (const [serviceName, service] of Object.entries(config.services ?? {})) {
      for (const port of service.ports ?? []) published.push({ serviceName, ...port });
    }
    if (published.length !== 1) {
      fail(`Compose must publish exactly one host port (Console loopback only); found ${published.length}`);
    } else {
      const port = published[0];
      if (port.serviceName !== "console" || port.host_ip !== "127.0.0.1" ||
          String(port.published) !== "4173" || Number(port.target) !== 8080) {
        fail("the only published port must be Console 127.0.0.1:4173 -> 8080");
      } else {
        pass("Compose publishes only Console on 127.0.0.1:4173");
      }
    }
    const networks = config.networks ?? {};
    if (networks.control?.internal !== true) {
      fail("Compose control network must be internal");
    } else {
      pass("control network is internal");
    }
    const serviceNetworks = (name) => Object.keys(config.services?.[name]?.networks ?? {});
    for (const name of ["database", "browser-runtime", "gateway", "mcp"]) {
      const attached = serviceNetworks(name);
      if (!attached.includes("control") || attached.includes("edge") || attached.includes("internet")) {
        fail(`${name} must attach only to the internal control network`);
      }
    }
    const egressNetworks = serviceNetworks("egress-proxy");
    if (!egressNetworks.includes("control") || !egressNetworks.includes("internet") || egressNetworks.includes("edge")) {
      fail("egress-proxy must be the only service bridging control and internet networks");
    }
    const consoleNetworks = serviceNetworks("console");
    if (!consoleNetworks.includes("control") || !consoleNetworks.includes("edge") || consoleNetworks.includes("internet")) {
      fail("console must attach to control and edge networks, never internet");
    }
    pass("Docker Compose configuration renders successfully");
  } catch (error) {
    const detail = error.stderr?.toString().trim().split("\n").slice(-3).join(" ");
    fail(`Docker Compose validation failed${detail ? `: ${detail}` : ""}`);
  }
}

if (process.exitCode) {
  console.error("\nPreflight failed. Fix the items above before starting or exposing the stack.");
  process.exit(1);
}
pass("deployment preflight passed");
