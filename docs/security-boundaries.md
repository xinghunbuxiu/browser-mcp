# Lixh Browser security boundaries

This document records the current Compose deployment boundary. It is a security baseline, not a claim that a containerized browser is a complete hostile-code sandbox.

## Network egress

- `control` is an internal Docker network. Browser Runtime and Gateway are attached to this network and have no direct Internet route.
- Egress Proxy is the only service attached to `control` and `internet`; browser traffic is configured to use it.
- Runtime launches Chromium and WebKit with the configured forward proxy. Production startup fails if the Runtime proxy is not configured.
- Squid accepts HTTPS CONNECT on port 443 only. Plain HTTP and non-standard destination ports are denied.
- Squid destination ACLs deny private, loopback, link-local, carrier-grade NAT, documentation, benchmarking, multicast, reserved IPv4 and special-use IPv6 ranges.
- Runtime URL validation rejects non-HTTPS URLs, URL credentials, non-standard ports, local/reserved hostname suffixes, single-label hostnames and non-public IP literals.
- Runtime request interception validates each HTTP(S) request and redirect. WebSockets and service workers are blocked in this deployment profile.

## Automated verification

The standard Compose E2E workflow checks that the Egress Proxy rejects representative IPv4 and IPv6 special-use destinations, including loopback, RFC1918, link-local, CGNAT, IPv4-mapped IPv6 and deprecated IPv6 site-local addresses. It also runs the end-to-end HTTPS navigation and screenshot flow through the proxy.

A CI-only Compose override now points Squid at a controlled DNS resolver and reduces the positive DNS cache TTL. The resolver initially maps the same test hostname to public address `1.1.1.1`; after a successful CONNECT, the test switches that hostname to `127.0.0.1`, waits for the configured cache TTL to expire, and retries CONNECT. The test requires (1) the public destination to connect, (2) a fresh DNS A lookup to occur, and (3) Squid to return 403 for the rebound loopback destination. The resolver and override exist only in CI; production continues to use the default resolver and `egress/squid.conf`.

The proxy image build runs Squid's configuration parser before producing the runtime image. The DNS rebinding test exercises Squid's actual resolver, destination ACL and CONNECT path; it does not prove immunity to every DNS implementation flaw or every possible resolver/connection race.

## Console origin, cookies and reverse-proxy trust

- Gateway requires an explicit canonical `LIXH_BROWSER_CONSOLE_ORIGIN`; production uses the public HTTPS origin and local development may use HTTP only on loopback.
- State-changing Console requests require an exact `Origin` match to this configured origin and a `Host` matching its configured host. An attacker-controlled request Host can no longer redefine the trusted Origin.
- `X-Forwarded-Host` and `X-Forwarded-Proto` are not used as authentication or Origin trust inputs. The outer reverse proxy must preserve the public Host and enforce its own explicit Host allowlist.
- Console session cookies remain `HttpOnly`, `SameSite=Lax`, and `Secure` when HTTPS is enabled. OAuth Bearer-token server-to-server requests do not require browser Origin headers.

## Process and storage isolation

- Browser Runtime runs as the non-root `pwuser` account.
- Runtime, Gateway, MCP and Egress containers use read-only root filesystems, dropped Linux capabilities, `no-new-privileges`, and process/memory/CPU limits.
- Browser artifacts are stored in a Runtime-only volume. There is no public artifact download endpoint.
- Browser contexts are isolated per session; cookies and local storage are not exported as a recovery feature.
- Runtime session close rejects new operations, drains in-flight BrowserContext operations, stops tracing and closes the context. Closing contexts continue to count against worker capacity until the close path finishes.

These container controls do not provide a separate kernel. Production deployments handling hostile websites or mutually untrusted tenants should add stronger OS-level isolation (for example, per-worker VMs or a hardened sandbox runtime), network policy enforcement, resource monitoring and an independently reviewed threat model.

## Remaining security work

- Validate configured Console origin and reverse-proxy Host preservation against the final public hostname and ingress; Gateway Origin/Host regression checks are covered by CI.
- Review OAuth client metadata, token audience, resource and scope handling against the final ChatGPT connector registration.
- Add production monitoring, secret rotation, database backup/restore drills and artifact retention controls.
- Implement multi-worker routing only with explicit worker identity and ownership reconciliation; the current deployment uses one configured Runtime endpoint.
