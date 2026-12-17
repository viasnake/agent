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
      await page
        .getByText("サービスは正常に応答しています")
        .waitFor({ timeout: 5000 });
      assert.equal(await page.getByRole("heading").innerText(), "接続診断");
      assert.equal(
        await page.locator("input, textarea, button, a, iframe").count(),
        0,
      );
      assert.doesNotMatch(
        await page.locator("body").innerText(),
        /Private conversation|設定|セッション/,
      );
      assert.deepEqual(await page.context().cookies(), []);
      assert.deepEqual([...requests].sort(), [
        "/",
        "/app.js",
        "/healthz",
        "/style.css",
      ]);
      await page.setViewportSize({ width: 340, height: 480 });
      await page.route("**/healthz", (route) => route.abort());
      await page.reload();
      await page
        .getByText("サービスに接続できません")
        .waitFor({ timeout: 5000 });
      assert.ok(
        await page.evaluate(() => document.body.scrollWidth <= innerWidth),
      );
      for (const path of [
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
