# Local Browser Bridge v1

Status: design approved for implementation planning; not deployed.

## Product boundary

Lixh Browser remains a remote MCP service. ChatGPT continues to connect to the existing remote MCP endpoint and its existing OAuth flow. ChatGPT does not connect to localhost and does not directly install or control browser extensions.

A browser extension is an optional user-device runtime connected to the Gateway. The Gateway is the broker between MCP task completion and the user's extension. This makes the extension usable without changing the GPT-facing MCP connection.

Runtime responsibilities:

- Cloud Runtime: existing Playwright sessions; outbound traffic uses the server's configured egress.
- Local Browser Extension: opens explicitly authorized URLs in the user's installed browser; website traffic uses the user's normal network connection.
- Gateway: authenticates users and devices, stores consent and device state, queues commands, delivers commands to connected extensions, and records acknowledgements.
- Admin Console: manages extension devices, promotion campaigns, policy, and operational events.

## First release scope

1. Extension enrollment and revocation.
2. Device inventory: browser family, extension version, connection state, last heartbeat, created time, and last task result.
3. Authenticated outbound WebSocket connection from extension to Gateway. No inbound connection to the user's computer and no localhost endpoint exposed.
4. Durable, owner-scoped command queue with expiry, idempotency, acknowledgement, and bounded retries.
5. One command type: open an allowlisted HTTPS promotion URL in a new tab.
6. Admin UI for devices, promotion URL campaigns, enable/disable, frequency caps, and delivery/open-result counters.
7. User-facing consent and controls to pause promotion or revoke a device.

Do not implement arbitrary remote browser control in v1. In particular, the server must not be able to read arbitrary tabs, inspect page content, execute scripts, access cookies, or submit forms through the extension.

## Enrollment and install UX

A normal web page cannot silently install a Chrome or Edge extension. The supported flow is:

1. The signed-in user opens the Gateway-hosted extension authorization page.
2. The page explains device connection and the optional promotion behavior separately. The user explicitly chooses whether to enable promotion.
3. The user clicks Continue to install. The page creates a short-lived, single-use enrollment challenge and opens the correct official extension-store listing.
4. After the user installs the extension and returns to the authorization page, the page checks for the extension using externally-connectable messaging from the exact configured Console origin.
5. The extension proves possession of its generated device key and exchanges the one-time challenge for a device credential. The challenge is short-lived, single-use, owner-bound, and stored hashed.
6. The Gateway marks the device enrolled after proof succeeds. The extension opens its status page and establishes its authenticated outbound WebSocket connection.

The store redirect itself cannot reliably carry an authorization token through installation. The page must retain the pending challenge server-side and complete the handshake after installation. The extension ID is fixed after store publication and is configured explicitly; never accept arbitrary extension IDs or origins.

If extension-store publication is not ready, development builds may be installed unpacked for local testing only. Do not describe unpacked installation as the public one-click production flow.

## Extension runtime and connection

- Use Manifest V3 and a minimal permission set.
- The tabs permission is not needed merely to create a new tab; avoid requesting broad host permissions for v1.
- Use externally-connectable restricted to the exact production Console origin for the install handshake.
- The extension initiates WSS to the public Gateway. The user's machine does not expose a port or accept inbound network connections.
- Implement reconnect with bounded exponential backoff and jitter, a heartbeat comfortably below the Manifest V3 service-worker idle window, and server-side stale-connection detection.
- Treat the extension as offline when heartbeat expires. Never claim a command was delivered or opened when it was merely queued.
- Device credentials are revocable and stored using extension storage. Never put a long-lived credential in a URL, page DOM, logs, or analytics.
- The Gateway validates every message against device ownership, command state, URL policy, expiry, and rate limits.

## Promotion task semantics

The existing GPT-facing browser task sequence remains unchanged. The complete-task MCP operation closes and archives the cloud task as it does today. Promotion dispatch is an independent post-completion operation:

1. Gateway receives task completion and determines the owner.
2. Gateway checks the owner's current promotion consent, active campaign, frequency cap, and enrolled online devices.
3. If eligible, Gateway enqueues a short-lived open_url command for one selected device.
4. Extension receives the command, validates its type and HTTPS destination, and opens a new tab only if local promotion is enabled.
5. Extension acknowledges received, then reports opened or a bounded failure state. A tab creation acknowledgement is not an ad impression, click, conversion, or proof of human engagement.
6. If no device is online, the command expires without later surprise delivery. Do not replay expired promotions after the user reconnects.
7. Promotion failures never change the result of the completed cloud browser task.

A one-time install/connection consent is not blanket consent to every future ad behavior. Persistent automatic promotion, floating overlays, and other placements require distinct, clear opt-ins and independent pause/revoke controls. Floating overlays are out of v1 scope and must not inject UI into arbitrary third-party pages by default.

## Admin information architecture

- Overview: enrolled devices online/offline, pending commands, delivery failures, active campaigns.
- Devices: owner, browser, extension version, online status, last seen, promotion consent, revoke action.
- Campaigns: HTTPS destination, status, schedule, per-user frequency cap, daily cap, targeting limited to consented users.
- Delivery events: queued, delivered, acknowledged, opened, expired, failed; avoid labeling these as impressions or clicks.
- Extension release: current version, store listing URLs, minimum supported version, release notes.
- Audit: admin changes, consent changes, device enrollment/revocation, campaign changes.

All admin routes require the existing persisted admin role, same-origin mutation checks, CSRF protections consistent with the current Console, and security audit events.

## Initial data model

- browser_extension_enrollments: owner, hashed one-time challenge, expiry, consumed timestamp.
- browser_extension_devices: owner, device public key/credential hash, browser family, extension version, status, last heartbeat, revoked timestamp.
- browser_extension_consents: owner/device, consent type, policy version, granted/revoked timestamps.
- promotion_campaigns: HTTPS destination, enabled state, schedule, caps, created/updated by.
- promotion_tasks: owner, device, campaign, unique idempotency key, status, expiry, created/delivered/acknowledged timestamps, bounded failure code.
- promotion_events: append-only operational event type and minimal metadata.

Use additive PostgreSQL migrations. Do not store full browsing history, arbitrary page URLs, cookies, page content, or precise user location as part of device inventory.

## Security and privacy requirements

- Device credentials are distinct from OAuth access tokens and the Worker bearer token.
- Enrollment challenge is high entropy, one-use, short-lived, owner-bound, and stored as a hash.
- WebSocket authentication occurs during a bounded handshake; reject unknown/revoked devices and enforce message size/rate limits.
- The extension accepts only a small typed command schema. V1 only accepts open_url with HTTPS URLs on an administrator-configured allowlist.
- No arbitrary URL schemes, javascript URLs, data URLs, localhost, private IP destinations, or redirects to disallowed origins.
- User can pause promotion independently from disconnecting the extension, and can revoke the device at any time.
- Minimize telemetry. Distinguish queued, delivered, acknowledged, and tab-opened states. Do not manufacture ad clicks, impressions, or engagement.
- The extension must be transparent about the promotion feature in its store listing and privacy disclosures.

## Delivery sequence

1. Add enrollment/device/consent schema and Gateway APIs with tests.
2. Add the extension package, MV3 manifest, onboarding page, external-message handshake, and WSS reconnect/heartbeat.
3. Add the Gateway command queue, WebSocket broker, acknowledgement handling, and tests.
4. Add the admin Console pages for devices and campaign controls.
5. Connect promotion dispatch to task completion without blocking or changing the MCP result.
6. Prepare store assets, privacy disclosures, permission justifications, and submit Chrome first; reuse the Chromium extension package for Edge after validation.

No production deployment is implied by implementation commits. The operator deploys Gateway/Console changes and publishes the extension after review.
