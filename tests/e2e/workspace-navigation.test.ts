import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer as portProbe } from "node:net";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { createServer } from "../../src/server.js";
import { answer, call, fixture, until } from "../support.js";

test("projects and chats have separate navigation, management, search and drafts", async (t) => {
  const f = await fixture([answer("見積を確認しました")]);
  const chatTitle = "移行費用の相談";
  const projectTitle = "移行計画の作成";
  const chat = await f.service.create(randomUUID(), chatTitle);
  await f.service.send(chat.id, randomUUID(), "見積資料を読みたい");
  await until(
    async () => (await f.service.conversation(chat.id)).status === "idle",
  );
  const project = await f.service.create(
    randomUUID(),
    projectTitle,
    undefined,
    undefined,
    true,
  );
  f.faux.setResponses([
    call("request_user_input", {
      question: "どの環境を対象にしますか？",
      options: ["本番", "検証"],
    }),
  ]);
  await f.service.send(
    project.id,
    randomUUID(),
    "見積資料から移行計画を作成して",
  );
  await until(
    async () =>
      (await f.service.dashboard()).projects[0]?.status === "decision",
  );

  const probe = portProbe();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const address = probe.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((done) => probe.close(() => done()));
  const origin = `http://127.0.0.1:${address.port}`;
  f.config.server.origins = [origin];
  const app = await createServer(f.service, resolve("dist/web") + "/");
  await app.listen({ host: "127.0.0.1", port: address.port });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  t.after(async () => {
    await browser.close();
    await app.close();
    await f.service.close();
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const drawer = page.locator("#sidebar");
  const opener = page.getByRole("button", {
    name: "ナビゲーションを開く",
    exact: true,
  });
  const openNavigation = () => opener.click();
  const projectMenu = page.getByRole("button", {
    name: `「${projectTitle}」の操作`,
    exact: true,
  });
  const projectLink = page.getByRole("link", {
    name: projectTitle,
    exact: true,
  });
  const projectsArea = drawer.getByRole("button", {
    name: "プロジェクト",
    exact: true,
  });
  const chatsArea = drawer.getByRole("button", {
    name: "チャット",
    exact: true,
  });
  const listNav = drawer.getByRole("link", { name: "一覧", exact: true });
  const breadcrumb = page.getByRole("link", {
    name: "プロジェクト一覧",
    exact: true,
  });
  const chats = drawer.getByRole("navigation", {
    name: "チャット一覧",
    exact: true,
  });
  const projectInChat = chats.getByRole("button", {
    name: projectTitle,
    exact: true,
  });

  await page.goto(origin + "/?projects=list");
  await projectLink.waitFor();
  assert.equal(await page.title(), "プロジェクト一覧 · Agent");
  await openNavigation();
  await until(() =>
    projectsArea.evaluate((button) => button === document.activeElement),
  );
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "hidden" });
  await until(() =>
    opener.evaluate((button) => button === document.activeElement),
  );
  await openNavigation();
  assert.equal(await projectsArea.getAttribute("aria-pressed"), "true");
  assert.equal(await listNav.getAttribute("aria-current"), "page");
  assert.equal(await chats.count(), 0);
  await chatsArea.click();
  const chatLink = chats.getByRole("button", { name: chatTitle, exact: true });
  await chatLink.waitFor();
  assert.equal(await chatsArea.getAttribute("aria-pressed"), "true");
  assert.equal(
    await drawer.getByRole("link", { name: "活動履歴", exact: true }).count(),
    0,
  );
  assert.equal(await projectInChat.count(), 0);
  const search = drawer.getByRole("searchbox", { name: "チャットを検索" });
  await search.fill("移行");
  assert.equal(await projectInChat.count(), 0);
  await search.fill("見積資料");
  const hits = chats
    .getByRole("region", { name: "会話本文の検索結果" })
    .locator(".search-result");
  await hits.first().waitFor();
  assert.equal(await hits.count(), 1);
  await hits.first().click();
  await page
    .locator(".search-current")
    .getByText("見積資料を読みたい", { exact: true })
    .waitFor();
  assert.equal(new URL(page.url()).searchParams.get("chat"), chat.id);
  await page.locator("#message").fill("チャットの未送信メモ");
  await openNavigation();
  await projectsArea.click();
  await page.goBack();
  await page.getByRole("heading", { name: chatTitle, exact: true }).waitFor();
  assert.equal(
    await page.locator("#message").inputValue(),
    "チャットの未送信メモ",
  );
  await page.goForward();
  await openNavigation();
  await listNav.click();
  const projectSearch = page.getByRole("searchbox", {
    name: "プロジェクトを検索",
  });
  await projectSearch.fill("見積資料");
  await page
    .getByText("すべてのプロジェクトの会話本文を検索", { exact: true })
    .click();
  const projectHits = page.getByRole("region", { name: "会話本文の検索結果" });
  await projectHits.locator(".search-result").first().waitFor();
  assert.equal(
    await projectHits.getByText(chatTitle, { exact: true }).count(),
    0,
  );
  await projectHits
    .locator(".search-result")
    .filter({ hasText: projectTitle })
    .first()
    .click();
  await page
    .locator(".search-current")
    .getByText("見積資料から移行計画を作成して", { exact: true })
    .waitFor();
  assert.equal(new URL(page.url()).searchParams.get("project"), project.id);
  await page.goBack();
  await projectSearch.fill("");
  await projectLink.click();
  const files = page.getByRole("tab", { name: "ファイル", exact: true });
  await files.click();
  assert.equal(await page.title(), projectTitle + " · Agent");
  await openNavigation();
  await drawer.getByRole("button", { name: "設定", exact: true }).click();
  await page.waitForURL((url) => url.searchParams.has("settings"));
  await page.goBack();
  await files.waitFor();
  assert.equal(await files.getAttribute("aria-selected"), "true");
  await projectMenu.click();
  const actions = page.getByRole("dialog", { name: "プロジェクトの操作" });
  await actions
    .getByRole("button", { name: "アーカイブ", exact: true })
    .click();
  await until(
    async () => !!(await f.service.conversation(project.id)).archived,
  );
  await breadcrumb.click();
  const states = page.getByRole("combobox", { name: "表示対象" });
  await states.waitFor();
  assert.equal(await projectLink.count(), 0);
  await states.selectOption("archived");
  await projectLink.click();
  await projectMenu.click();
  await actions
    .getByRole("button", { name: "アーカイブから戻す", exact: true })
    .click();
  await until(async () => !(await f.service.conversation(project.id)).archived);
  await projectMenu.click();
  await actions.getByRole("button", { name: "ピン留め", exact: true }).click();
  await until(async () => !!(await f.service.conversation(project.id)).pinned);
  await f.service.create(
    randomUUID(),
    "新しいプロジェクト",
    undefined,
    undefined,
    true,
  );
  await breadcrumb.click();
  await states.selectOption("all");
  const firstRow = page
    .getByRole("table", { name: "プロジェクト一覧" })
    .getByRole("row")
    .nth(1);
  await firstRow.getByRole("img", { name: "ピン留め済み" }).waitFor();
  assert.equal(
    await firstRow
      .getByRole("link", { name: projectTitle, exact: true })
      .count(),
    1,
  );

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(origin + "/?chat=" + project.id);
  await page.waitForURL((url) => url.search === "?project=" + project.id);
  assert.equal(await projectsArea.getAttribute("aria-pressed"), "true");
  assert.equal(await chats.count(), 0);
  await chatsArea.click();
  await search.waitFor();
  assert.equal(new URL(page.url()).search, "?chats");
  assert.equal(await projectInChat.count(), 0);

  await page.goto(origin + "/?project=" + chat.id);
  await page.waitForURL((url) => url.search === "?chat=" + chat.id);
  await chatLink.waitFor();
  assert.equal(await chatsArea.getAttribute("aria-pressed"), "true");
  assert.equal(await chatLink.getAttribute("aria-current"), "true");
  await projectsArea.click();
  await listNav.waitFor();
  await chatsArea.click();
  await page.getByRole("heading", { name: chatTitle, exact: true }).waitFor();
  assert.equal(new URL(page.url()).search, "?chat=" + chat.id);
});
