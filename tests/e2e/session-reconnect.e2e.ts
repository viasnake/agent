import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { withBrowser } from "./browser.js";
import { fixture } from "../fixtures/support.js";
import { createServer } from "../../src/http/server.js";

test("a restarted server gets a new browser session and restores the live subscription without losing a draft", async () => {
  await using f = await fixture();
  const target = await f.service.sessions.create(
    randomUUID(),
    "削除するセッション",
  );
  const visible = await f.service.sessions.create(
    randomUUID(),
    "表示中のセッション",
  );
  await withBrowser(
    f.service,
    async ({ browser, origin, app: server, cleanup }) => {
      const page = await browser.newPage();

      await page.goto(origin);
      const subscription = page.waitForResponse(
        (response) =>
          response.url() ===
            `${origin}/api/conversations/${visible.id}/events` && response.ok(),
      );
      await page
        .getByRole("button", { name: "表示中のセッション", exact: true })
        .click();
      await subscription;
      await page.locator("#message").fill("保持する下書き");
      await page
        .getByRole("button", {
          name: "「削除するセッション」の操作",
          exact: true,
        })
        .click();
      await page
        .getByRole("button", { name: "セッションを削除", exact: true })
        .click();
      const dialog = page.getByRole("dialog", {
        name: "セッションを削除",
        exact: true,
      });
      assert.deepEqual(await dialog.locator("p").allTextContents(), [
        "削除するセッション",
        "会話、進捗履歴、作業ファイルを削除します。",
      ]);
      const started = performance.now();
      const deadline = setTimeout(
        () => server.server.closeAllConnections(),
        5000,
      );
      try {
        await server.close();
      } finally {
        clearTimeout(deadline);
      }
      assert.ok(
        performance.now() - started < 5000,
        "server shutdown closes the active conversation subscription",
      );
      const restarted = await createServer(
        f.service,
        resolve("dist/web") + "/",
      );
      const restored = page.waitForResponse(
        (response) =>
          response.url() ===
            `${origin}/api/conversations/${visible.id}/events` && response.ok(),
        { timeout: 15000 },
      );
      cleanup.defer(() => restarted.close());
      await restarted.listen({
        host: "127.0.0.1",
        port: Number(new URL(origin).port),
      });
      await restored;
      await dialog.getByRole("button", { name: "削除", exact: true }).click();
      await dialog.waitFor({ state: "hidden", timeout: 5000 });
      assert.equal(
        (await f.service.sessions.list()).some((s) => s.id === target.id),
        false,
      );
      assert.equal(
        await page.locator("#message").inputValue(),
        "保持する下書き",
      );
    },
  );
});
