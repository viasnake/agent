import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "../../src/server.js";
import { fixture } from "../support.js";

test("the index owns the thread list and the global navigation works by keyboard at desktop and mobile sizes", async () => {
  const f = await fixture();
  const titles = ["月末の集計", "見積書の確認"];
  for (const title of titles) await f.service.create(randomUUID(), title);
  const origin = "http://127.0.0.1:3899";
  f.config.server.origins = [origin];
  const server = await createServer(f.service, resolve("dist/web") + "/");
  await server.listen({ host: "127.0.0.1", port: 3899 });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({
      viewport: { width: 1320, height: 900 },
    });
    const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
    const index = nav.getByRole("link", { name: "スレッド", exact: true });
    const table = page.getByRole("table", { name: "スレッド一覧" });
    const subjects = table.getByRole("link");
    const title = titles[0]!;
    const visibleTitle = page
      .getByText(title, { exact: true })
      .filter({ visible: true });
    await page.goto(origin + "/?projects=home");
    await page
      .getByRole("heading", { name: "スレッド", exact: true })
      .waitFor();
    assert.equal(await index.getAttribute("aria-current"), "page");
    await table.getByRole("link", { name: title, exact: true }).waitFor();
    const search = page.getByRole("searchbox", { name: "スレッド一覧を検索" });
    const filter = page.getByRole("button", { name: /^未読 / });
    await search.fill(title);
    await filter.click();
    assert.equal(await index.getAttribute("href"), "?view=threads");
    const newTabPromise = page.context().waitForEvent("page");
    await index.click({ modifiers: ["Control"] });
    const newTab = await newTabPromise;
    await newTab
      .getByRole("heading", { name: "スレッド", exact: true })
      .waitFor();
    assert.equal(new URL(newTab.url()).search, "?view=threads");
    assert.equal(
      await newTab
        .getByRole("searchbox", { name: "スレッド一覧を検索" })
        .inputValue(),
      "",
    );
    await newTab.close();
    const filtered = new URL(page.url()).search;
    assert.equal(new URLSearchParams(filtered).get("q"), title);
    assert.equal(new URLSearchParams(filtered).get("filter"), "unread");
    await index.click();
    assert.equal(new URL(page.url()).search, "?view=threads");
    assert.equal(await search.inputValue(), "");
    assert.equal(await filter.getAttribute("aria-pressed"), "false");
    await page.goBack();
    assert.equal(new URL(page.url()).search, filtered);
    assert.equal(await search.inputValue(), title);
    assert.equal(await filter.getAttribute("aria-pressed"), "true");
    await index.click();
    await subjects.first().waitFor();
    assert.deepEqual(
      (await subjects.allTextContents()).sort(),
      [...titles].sort(),
    );

    const settings = nav.getByRole("button", { name: "設定", exact: true });
    const statistics = nav.getByRole("button", { name: "全スレッドの統計" });
    const terminal = nav.getByRole("link", { name: "ターミナル" });
    for (const width of [1320, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await table.count(), 1);
      assert.equal(await visibleTitle.count(), 1);
      for (const control of [index, statistics, terminal, settings]) {
        const rect = await control.boundingBox();
        assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width);
        assert.ok(rect.width >= 44 && rect.height >= 44);
      }
      const link = table.getByRole("link", { name: title, exact: true });
      await link.focus();
      await page.keyboard.press("Enter");
      await page.getByRole("heading", { name: title, exact: true }).waitFor();
      assert.equal(await index.getAttribute("aria-current"), "location");
      assert.equal(await table.count(), 0);
      assert.equal(
        await page.getByText(titles[1]!, { exact: true }).count(),
        0,
      );
      assert.equal(await search.count(), 0);

      await settings.focus();
      await page.keyboard.press("Enter");
      await page.getByRole("heading", { name: "設定", exact: true }).waitFor();
      assert.equal(await settings.getAttribute("aria-current"), "page");
      assert.equal(await index.getAttribute("aria-current"), null);
      assert.equal(await table.count(), 0);
      assert.equal(await visibleTitle.count(), 0);
      await index.focus();
      await page.keyboard.press("Enter");
      await table.getByRole("link", { name: title, exact: true }).waitFor();
      assert.equal(await index.getAttribute("aria-current"), "page");
    }
  } finally {
    await browser.close();
    await server.close();
    await f.service.close();
  }
});
