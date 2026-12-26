# Lixh Browser Console

React + Vite PC web console for operating Browser Runtime sessions through the authenticated Gateway.

## Local development

Start Browser Runtime and Gateway first. Configure Gateway secrets as described in [Gateway README](../gateway/README.md), then start Gateway:

```bash
cd gateway
cp .env.example .env
# Set the required secrets in the process environment.
npm install
npm start
```

In another terminal:

```bash
cd console
npm install
npm run dev
```

Vite listens on `127.0.0.1:4173` and proxies `/api` to Gateway at `127.0.0.1:4319`.

## Included functionality

- Administrator login using the Gateway's HttpOnly session cookie.
- Desktop Chromium at 1440 × 1000, iPad/WebKit, Android/Chromium (Pixel 7) and iPhone/WebKit (iPhone 13) profiles.
- Create and close isolated browser sessions.
- Navigate, use back/forward history, and manage tabs.
- View the active page through authenticated JPEG screenshot polling every 1.5 seconds. Click directly on the preview and use the mouse wheel to interact with the remote page. This is periodic image refresh, not a video stream or WebRTC.
- Execute validated browser actions: selector click/fill/type/scroll/wait/select, allowlisted keyboard presses, viewport-coordinate clicks, drags, and wheel scrolling.
- Review navigation and action events for the current session.

The browser UI never receives the Browser Runtime bearer token. All browser operations pass through Gateway, which enforces session ownership.

## Runtime limitations

- Desktop uses a fixed 1440 × 1000 viewport. iPad and mobile profiles emulate browser characteristics; they are not physical devices or WeChat clients.
- Browser sessions currently live in the Browser Runtime process. Gateway persists ownership metadata, but a Runtime restart can invalidate active browser contexts.
- Screenshot polling is not a continuous video stream.
- BrowserContext isolation is not an OS/container security boundary. Production deployment requires infrastructure-level isolation and network egress controls.
- The initial Console login supports the Gateway administrator/session model; this is not a fully featured multi-tenant user-management interface.
