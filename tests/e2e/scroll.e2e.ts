import { returnToSession } from "./navigation.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { withBrowser } from "./browser.js";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fixture } from "../fixtures/support.js";

async function settle(page: Page) {
  await page.locator("#transcript").evaluate(async (viewport) => {
    let previous = "";
    let stable = 0;
    for (let frame = 0; frame < 180; frame++) {
      await new Promise(requestAnimationFrame);
      const { top, width, height } = viewport.getBoundingClientRect();
      const current = [
        top,
        width,
        height,
        viewport.scrollTop,
        viewport.scrollHeight,
      ].join(",");
      stable = current === previous ? stable + 1 : 0;
      if (stable === 3) return;
      previous = current;
    }
    throw new Error("Transcript did not settle");
  });
}

async function atBottom(page: Page) {
  await page.waitForFunction(() => {
    const view = document.querySelector("#transcript");
    return (
      view &&
      view.clientHeight > 0 &&
      view.scrollHeight > view.clientHeight &&
      Math.abs(view.scrollHeight - view.clientHeight - view.scrollTop) < 2
    );
  });
  await settle(page);
  assert.ok(Math.abs((await position(page)).bottom) < 2);
}

async function assertShell(page: Page) {
  const positions = await page.evaluate(() =>
    [
      document.documentElement,
      document.body,
      ...document.querySelectorAll(
        "#root, #app, .workspace, #chat-panel, .chat-thread, #sidebar",
      ),
    ].map((node) => ({
      name: node.id || node.className || node.tagName,
      top: node.scrollTop,
      left: node.scrollLeft,
    })),
  );
  for (const position of positions) {
    assert.equal(
      position.top,
      0,
      `${position.name} must not scroll vertically`,
    );
    assert.equal(
      position.left,
      0,
      `${position.name} must not scroll horizontally`,
    );
  }
  assert.equal(
    await page
      .locator(".conversation-header")
      .evaluate((node) => node.getBoundingClientRect().top),
    0,
  );
}
async function position(page: Page) {
  return page.locator("#transcript").evaluate((viewport) => {
    const bounds = viewport.getBoundingClientRect();
    const messages = [
      ...viewport.querySelectorAll<HTMLElement>("[data-entry-id]"),
    ];
    const message =
      messages.find(
        (node) =>
          node.getBoundingClientRect().top >= bounds.top &&
          node.getBoundingClientRect().top < bounds.bottom,
      ) ??
      messages.find((node) => node.getBoundingClientRect().bottom > bounds.top);
    return {
      id: message?.dataset.entryId,
      offset: (message?.getBoundingClientRect().top ?? 0) - bounds.top,
      bottom:
        viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop,
    };
  });
}

test("search, tabs, resizing and history loading retain the reading position without moving the shell", async () => {
  await using f = await fixture();
  const session = await f.service.sessions.create(
    randomUUID(),
    "表示位置の確認",
  );
  const pi = await f.service.sessions.piConversation(session.id);
  for (let index = 0; index < 80; index++) {
    await pi.submit(
      {
        type: "write",
        entry: {
          kind: "test.history",
          model: [
            {
              role: "user",
              content: `位置確認 ${String(index).padStart(3, "0")}\n${"折り返しを含む長い会話の表示位置を確認します。".repeat(12)}`,
              timestamp: Date.now(),
            },
          ],
        },
      },
      ctx,
    );
  }
  await withBrowser(f.service, async ({ browser, origin }) => {
    for (const width of [1000, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        reducedMotion: width === 390 ? "reduce" : "no-preference",
        colorScheme: width === 390 ? "light" : "dark",
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(origin);
      if (width < 768)
        await page
          .getByRole("button", { name: "ナビゲーションを開く", exact: true })
          .click();
      await page
        .getByRole("button", { name: "表示位置の確認", exact: true })
        .click();
      await page.locator(".message").first().waitFor();
      await atBottom(page);
      await page.locator("#message").fill("未送信の下書き");
      await page
        .getByRole("button", { name: "会話内を検索", exact: true })
        .click();
      const search = page.getByRole("region", {
        name: "会話内を検索",
        exact: true,
      });
      await search.getByRole("searchbox").fill("位置確認 065");
      await search.locator(".search-result").click();
      const selected = page.locator(".search-current");
      await selected.filter({ hasText: "位置確認 065" }).waitFor();
      await settle(page);
      await assertShell(page);
      assert.equal(await selected.count(), 1);
      const before = await selected.evaluate(
        (node) => node.getBoundingClientRect().top,
      );
      await search
        .getByRole("button", { name: "検索を閉じる", exact: true })
        .click();
      await search.waitFor({ state: "hidden" });
      await settle(page);
      await assertShell(page);
      assert.ok(
        Math.abs(
          (await selected.evaluate(
            (node) => node.getBoundingClientRect().top,
          )) - before,
        ) < 2,
        "Closing search retains the result at its screen position",
      );
      assert.equal(
        await page.locator("#message").inputValue(),
        "未送信の下書き",
      );
      assert.equal(
        await page.evaluate(() => document.activeElement?.id),
        "message",
      );
      const reading = await position(page);
      assert.ok(reading.id);
      const assertReading = async (action: string) => {
        await settle(page);
        const current = await position(page);
        assert.equal(current.id, reading.id, action);
        assert.ok(
          Math.abs(current.offset - reading.offset) < 2,
          `${action}: expected offset ${reading.offset}, got ${current.offset}`,
        );
        await assertShell(page);
      };
      await page.getByRole("tab", { name: "ファイル", exact: true }).click();
      await page.locator("#transcript").waitFor({ state: "hidden" });
      await page.getByRole("tab", { name: "会話", exact: true }).click();
      await assertReading("Tabs retain the reading position");
      const toggle =
        width < 768 ? "ナビゲーションを開く" : "ナビゲーションを閉じる";
      await page.getByRole("button", { name: toggle, exact: true }).click();
      await settle(page);
      if (width < 768) await page.locator("#sidebar .sidebar-close").click();
      else
        await page
          .getByRole("button", { name: "ナビゲーションを開く", exact: true })
          .click();
      await assertReading("Sidebar round trip retains the reading position");
      await page.setViewportSize({ width, height: 680 });
      await settle(page);
      await page.setViewportSize({ width, height: 900 });
      await assertReading("Window resizing retains the reading position");
      await page.locator("#message").fill("複数行の下書き\n".repeat(6));
      await settle(page);
      await page.locator("#message").fill("未送信の下書き");
      await assertReading("Composer resizing retains the reading position");
      if (width < 768)
        await page
          .getByRole("button", { name: "ナビゲーションを開く", exact: true })
          .click();
      await page.getByRole("button", { name: "設定", exact: true }).click();
      await page.getByRole("button", { name: "記憶", exact: true }).click();
      await returnToSession(page);
      await assertReading("Settings retain the reading position");
      assert.equal(
        await page.locator("#message").inputValue(),
        "未送信の下書き",
      );
      await page
        .getByRole("button", { name: "最新のメッセージへ", exact: true })
        .click();
      await atBottom(page);
      await page
        .getByRole("button", { name: "会話内を検索", exact: true })
        .click();
      await search.getByRole("searchbox").press("Escape");
      await search.waitFor({ state: "hidden" });
      await atBottom(page);
      await page
        .getByRole("button", { name: "会話内を検索", exact: true })
        .click();
      await search.getByRole("searchbox").fill("位置確認 005");
      const result = search
        .locator(".search-result")
        .filter({ hasText: "位置確認 005" });
      const more = search.getByRole("button", {
        name: "さらに検索",
        exact: true,
        disabled: false,
      });
      for (let attempt = 0; attempt < 3; attempt++) {
        await result.or(more).first().waitFor();
        if (await result.isVisible()) break;
        await more.click();
      }
      await result.click();
      await selected.filter({ hasText: "位置確認 005" }).waitFor();
      await settle(page);
      await assertShell(page);
      assert.match((await selected.textContent()) ?? "", /位置確認 005/);
      await search.getByRole("searchbox").press("Escape");
      await search.waitFor({ state: "hidden" });
      await settle(page);
      await assertShell(page);
      assert.equal(await search.count(), 0);
      await page.reload();
      if (width < 768)
        await page
          .getByRole("button", { name: "ナビゲーションを開く", exact: true })
          .click();
      await page
        .getByRole("button", { name: "表示位置の確認", exact: true })
        .click();
      await page.locator(".message").first().waitFor();
      await atBottom(page);
      await page.locator("#transcript").evaluate((node) => {
        node.scrollTop = 80;
      });
      await settle(page);
      const oldest = page.locator(".message").first();
      const oldestId = await oldest.getAttribute("data-entry-id");
      const oldestTop = await oldest.evaluate(
        (node) => node.getBoundingClientRect().top,
      );
      const count = await page.locator(".message").count();
      await page.locator("#transcript").evaluate((node) => {
        node.scrollTop = 32;
      });
      await page.waitForFunction(
        (count) => document.querySelectorAll(".message").length > count,
        count,
      );
      await settle(page);
      const retained = page.locator(`[data-entry-id="${oldestId}"]`);
      assert.ok(
        Math.abs(
          (await retained.evaluate(
            (node) => node.getBoundingClientRect().top,
          )) -
            (oldestTop + 48),
        ) < 2,
        `Prepending history retains the existing message position: ${JSON.stringify({ width, oldestTop, newTop: await retained.evaluate((node) => node.getBoundingClientRect().top), position: await position(page) })}`,
      );
      await assertShell(page);
      assert.deepEqual(errors, []);
      await page.close();
    }
  });
});
