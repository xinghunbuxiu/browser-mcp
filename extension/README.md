# Lixh Browser MCP Extension

This is the unpacked Manifest V3 extension for the Browser MCP device channel. It is not yet published in the Chrome Web Store or Edge Add-ons.

For deployment-host rollout, environment configuration and end-to-end device verification, see [Extension deployment and test](../docs/extension-deployment-and-test.md).

## Install locally

1. Obtain the repository source on the computer that will run the extension.
2. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge.
3. Enable Developer mode.
4. Choose **Load unpacked** and select this repository's `extension/` directory.
5. In Browser Console, create a device enrollment challenge.
6. Open the extension popup. Enter the public Gateway origin (for example, `https://browser.example.com`) and paste the challenge.
7. Approve the requested optional host permission for that Gateway. The extension uses it only to connect to the configured Gateway.
8. Confirm the device appears in Browser Console.

The challenge expires after five minutes and can be consumed only once. If it expires, create a new challenge. Do not share the challenge or the extension's device credential.

## Permissions and behavior

- `storage`: stores the Gateway origin, device credential and connection status locally.
- `alarms`: maintains the connection heartbeat and reconnect schedule.
- Optional host permission: only the Gateway origin entered during pairing.
- The extension opens only HTTPS URLs sent by the authenticated Gateway. The Gateway additionally enforces the exact hostname allowlist configured with `LIXH_BROWSER_PROMOTION_ALLOWED_HOSTS`.
- The extension does not read cookies, inspect existing tabs, inject scripts, submit forms, or click page content.
- Promotion delivery is disabled until the account owner explicitly enables promotion consent in Browser Console.
- Revoking a device in Console disconnects it and invalidates its pending connection tickets.

The extension creates an inactive new tab. An `opened` acknowledgement means the browser created that tab; it does not assert that the page loaded, an advertisement was viewed, or a click/conversion occurred.
