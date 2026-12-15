import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { chromium, webkit } from "playwright";
import { createDeviceContext } from "../dist/session-manager.js";

const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end("<!doctype html><html><body>Lixh Browser isolation probe</body></html>");
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("test server failed to bind");
const origin = `http://127.0.0.1:${address.port}`;

after(async () => {
  await new Promise(resolve => server.close(resolve));
});

for (const [profile, engine, expectedAgent] of [
  ["android", chromium, /Android/i],
  ["iphone", webkit, /iPhone/i]
]) {
  test(`${profile} profile has mobile signals and isolated browser storage`, { timeout: 120_000 }, async () => {
    const browser = await engine.launch({ headless: true });
    let first;
    let second;
    try {
      first = await createDeviceContext(browser, profile);
      second = await createDeviceContext(browser, profile);

      const firstPage = await first.newPage();
      await firstPage.goto(origin);
      const userAgent = await firstPage.evaluate(() => navigator.userAgent);
      assert.match(userAgent, expectedAgent);
      assert.equal(await firstPage.evaluate(() => "ontouchstart" in window), true);
      await firstPage.evaluate(() => localStorage.setItem("private-marker", "context-one"));
      await first.addCookies([{
        name: "gp_session_probe",
        value: "context-one",
        url: origin,
        httpOnly: true,
        secure: false,
        sameSite: "Lax"
      }]);

      const secondPage = await second.newPage();
      await secondPage.goto(origin);
      assert.equal(await secondPage.evaluate(() => localStorage.getItem("private-marker")), null);
      assert.equal((await second.cookies(origin)).some(cookie => cookie.name === "gp_session_probe"), false);
      assert.equal((await first.cookies(origin)).some(cookie => cookie.name === "gp_session_probe"), true);
    } finally {
      await first?.close();
      await second?.close();
      await browser.close();
    }
  });
}
