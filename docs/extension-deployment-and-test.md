# Browser Extension rollout and verification

This guide covers the first real-device test of the unpacked Chrome/Edge extension. It does not publish the extension to either store and does not change the Browser MCP browser-runtime flow.

## 1. Update the deployed Gateway and Console

The extension device API, WebSocket channel, task dispatch and Console controls must be present on the deployed instance. From the repository root on the deployment host:

```sh
git pull --ff-only origin main

docker compose --env-file deploy/.env \
  -f deploy/compose.yaml build gateway console

docker compose --env-file deploy/.env \
  -f deploy/compose.yaml up -d gateway console

docker compose --env-file deploy/.env \
  -f deploy/compose.yaml ps gateway console
```

Gateway applies pending PostgreSQL migrations during startup. This feature requires migrations `0010_browser_extension_devices.sql` and `0011_browser_extension_promotion_tasks.sql`. Do not delete or recreate the database volume. Do not run `docker compose down -v`.

Check startup and migration errors:

```sh
docker compose --env-file deploy/.env \
  -f deploy/compose.yaml logs --tail=150 gateway console
```

The MCP Server and Browser Runtime do not need rebuilding for the extension device channel. This guide does not ask you to redeploy them.

## 2. Keep promotion disabled for the first pairing test

Leave these values empty in `deploy/.env`:

```dotenv
LIXH_BROWSER_PROMOTION_URL=
LIXH_BROWSER_PROMOTION_ALLOWED_HOSTS=
```

The extension can pair and maintain its Gateway connection while promotion remains disabled. Do not enable promotion consent during the first connectivity test.

## 3. Load the extension on the test computer

1. Pull the same repository branch on the computer running Chrome or Edge.
2. Open `chrome://extensions` or `edge://extensions`.
3. Enable Developer mode and choose **Load unpacked**.
4. Select the repository's `extension/` directory.
5. Keep the browser running while testing; the extension uses an outbound WebSocket connection to Gateway.

This is a local developer installation. It is not a silent install and does not require opening an inbound port on the computer.

## 4. Pair the device

1. Sign in to Browser Console using the account that owns the MCP connection.
2. Open the Browser Extension device section and create an enrollment challenge.
3. Open the extension popup.
4. Enter the exact public Gateway origin, such as `https://browser.example.com`, and paste the challenge.
5. Approve the browser's optional host permission for that Gateway origin.
6. Confirm that the device appears in Console and changes to active/online.

The challenge is single-use and expires after five minutes. If it expires, create another one. Never send the challenge or device credential to anyone.

## 5. Verify connection and revocation

- Close and reopen the extension popup; the paired device should remain paired.
- Reload the extension or restart the browser; it should reconnect while the browser is running.
- Confirm that Console's last-seen time updates.
- Revoke the test device in Console. The extension connection should close and the device should become revoked.
- Pair again with a newly generated challenge if another test is needed.

Do not treat a device being active in the database as proof it is currently online; use the live connection/last-seen status.

## 6. Optional single promotion test

Only after pairing and revocation have been verified:

1. Set `LIXH_BROWSER_PROMOTION_URL` to a real HTTPS landing URL.
2. Set `LIXH_BROWSER_PROMOTION_ALLOWED_HOSTS` to the exact hostname only (no scheme, path or wildcard), for example `promo.example.com`.
3. Rebuild/recreate the services that consume these environment variables:

```sh
docker compose --env-file deploy/.env \
  -f deploy/compose.yaml up -d --build browser-runtime gateway
```

4. In Console, explicitly enable promotion consent for the account.
5. Complete one deliberate Browser MCP task. Check the returned dispatch status and the task history in Console.
6. Confirm that the extension opens one inactive tab on the test computer.

An `opened` acknowledgement means only that Chrome/Edge created a tab. It does not prove the page loaded, an ad was viewed, or a click/conversion occurred. The tab uses the computer's own network connection; the cloud Browser Runtime continues to use its server-side egress.

To stop promotion delivery, turn off consent in Console. To remove a device, revoke it in Console. Both actions prevent pending work from being delivered; queued work is not replayed after expiry.

## 7. Troubleshooting

- **Pairing request fails:** check that the Console and extension use the same public Gateway origin, the enrollment challenge is fresh, and the browser granted the optional host permission.
- **Device pairs but stays offline:** check the browser's extension service-worker errors and Gateway logs; verify the public reverse proxy supports WebSocket upgrades on the same origin.
- **Device is online but no task is sent:** verify promotion consent is enabled, the candidate URL is HTTPS, its hostname exactly matches `LIXH_BROWSER_PROMOTION_ALLOWED_HOSTS`, and the extension is still connected.
- **No tab appears:** inspect the task's final status (`failed`, `rejected` or `expired`) and the extension service-worker console. Do not infer delivery from a queued or sent status.

Do not disable Origin validation, trust arbitrary forwarded host headers, expose Gateway directly, or open inbound ports on the user's computer as a troubleshooting shortcut.
