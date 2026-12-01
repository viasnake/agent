import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "../../src/server.js";
import { fixture } from "../support.js";

test("the thread index is reachable from the sidebar and mobile drawer and preserves native navigation", async () => {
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
    const sidebar = page.locator("#sidebar");
    const index = sidebar.getByRole("link", { name: "スレッド", exact: true });
    const subjects = sidebar.locator(".conversation-item");
    const title = titles[0]!;
    await page.goto(origin + "/?projects=home");
    await page
      .getByRole("heading", { name: "スレッド", exact: true })
      .waitFor();
    assert.equal(await index.getAttribute("aria-current"), "page");
    await sidebar.getByRole("button", { name: title, exact: true }).waitFor();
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
    const order = await subjects.allTextContents();
    assert.deepEqual([...order].sort(), [...titles].sort());

    await page
      .getByRole("main")
      .getByRole("link", { name: title, exact: true })
      .click();
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
    assert.equal(await index.getAttribute("aria-current"), "location");
    assert.deepEqual(await subjects.allTextContents(), order);
    await sidebar.getByRole("button", { name: "スレッド一覧を閉じる" }).click();
    await page.getByRole("link", { name: "スレッド一覧に戻る" }).click();
    await page.reload();
    await index.waitFor();
    assert.equal(
      await sidebar.locator(".sidebar-toggle").getAttribute("aria-expanded"),
      "false",
    );
    assert.equal(await subjects.first().isVisible(), false);

    await page.setViewportSize({ width: 390, height: 844 });
    const menu = page.getByRole("button", {
      name: "スレッド一覧を開く",
      exact: true,
    });
    await menu.click();
    await sidebar.getByRole("button", { name: title, exact: true }).waitFor();
    assert.deepEqual(await subjects.allTextContents(), order);
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () =>
        !document.querySelector(".sidebar-open") &&
        document.activeElement?.getAttribute("aria-controls") === "sidebar",
    );
    assert.equal(
      await menu.evaluate((el) => el === document.activeElement),
      true,
    );
    await menu.click();
    await sidebar.getByRole("button", { name: "設定", exact: true }).click();
    await page.getByRole("heading", { name: "設定", exact: true }).waitFor();
    await menu.click();
    await index.click();
    await page
      .getByRole("heading", { name: "スレッド", exact: true })
      .waitFor();
    assert.equal(await sidebar.isVisible(), false);
    assert.equal(
      await page
        .locator(".workspace-stack")
        .evaluate((el) => el.getBoundingClientRect().bottom),
      844,
    );
    await page.setViewportSize({ width: 1320, height: 900 });
    assert.equal(await subjects.first().isVisible(), false);
    await sidebar.locator(".sidebar-toggle").click();
    assert.deepEqual(await subjects.allTextContents(), order);
  } finally {
    await browser.close();
    await server.close();
    await f.service.close();
  }
});
