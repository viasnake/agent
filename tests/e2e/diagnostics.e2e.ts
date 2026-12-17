import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { fixture } from "../fixtures/support.js";
import { withBrowser } from "./browser.js";

test("the deployed page shows only diagnostics without opening a management session", async () => {
  await using f = await fixture();
  await f.service.sessions.create(randomUUID(), "Private conversation");
  await withBrowser(
    f.service,
    async ({ browser, origin }) => {
      const page = await browser.newPage({
        viewport: { width: 840, height: 560 },
      });
      const requests = new Set<string>();
      page.on("request", (req) => requests.add(new URL(req.url()).pathname));
      await page.goto(origin + "/?settings=mcp");
      assert.equal(
        (await page.locator("body").innerText()).trim(),
        "Agent は正常に応答しています。",
      );
      assert.equal(
        await page
          .locator("script, link, input, textarea, button, a, iframe")
          .count(),
        0,
      );
      assert.deepEqual(await page.context().cookies(), []);
      assert.deepEqual([...requests], ["/"]);
      for (const path of [
        "/app.js",
        "/style.css",
        "/terminal",
        "/terminal.js",
        "/settings",
        "/sessions",
        "/bootstrap.css",
      ]) {
        assert.equal((await page.request.get(origin + path)).status(), 404);
      }
    },
    true,
  );
});
