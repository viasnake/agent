import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer as portProbe } from "node:net";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromium, type Browser } from "playwright";
import { createServer } from "../../src/server.js";
import { answer, call, fixture, until } from "../support.js";

test("a project keeps the original Markdown and its evidence available after a follow-up directive", async (t) => {
  const body = "### 問い合わせ窓口\n請求番号と発行日を添えてください。";
  const f = await fixture([
    call("project_report", {
      revision: 1,
      stage: "delivered",
      summary: "問い合わせ案内",
      deliverable: body,
      evidence: "請求番号と発行日の記載を確認",
    }),
    answer(
      '{"verdict":"accept","reason":"記載を確認","quotes":["請求番号と発行日を添えて"]}',
    ),
    answer("納品しました"),
  ]);
  t.after(async () => {
    await f.service.close();
    await rm(f.root, { recursive: true, force: true });
  });
  const { id } = await f.service.create(
    randomUUID(),
    "問い合わせ案内",
    undefined,
    undefined,
    true,
  );
  await f.service.send(
    id,
    randomUUID(),
    "請求番号と発行日を添えて問い合わせるよう案内文を書いて",
  );
  await until(
    async () => (await f.service.projects())[0]?.status === "delivered",
  );
  f.faux.setResponses([
    call("request_user_input", {
      question: "次の対象日は？",
      options: ["今日", "明日"],
    }),
  ]);
  await f.service.send(id, randomUUID(), "次の案内の対象日を相談");
  await until(
    async () => (await f.service.projects())[0]?.status === "decision",
  );
  const project = (await f.service.projects())[0]!;
  assert.equal(project.revision, 2);
  assert.equal(project.deliveryPost, undefined);

  const probe = portProbe();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const address = probe.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((done) => probe.close(() => done()));
  const origin = `http://127.0.0.1:${address.port}`;
  f.config.server.origins = [origin];
  const app = await createServer(f.service, resolve("dist/web") + "/");
  await app.listen({ host: "127.0.0.1", port: address.port });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ args: ["--no-sandbox"] });
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    await page.goto(origin + "/?project=" + id);
    await page.getByRole("tab", { name: "ファイル", exact: true }).click();
    const history = page.getByRole("region", { name: "納品文書" });
    const disclosure = history
      .locator("summary")
      .filter({ hasText: "問い合わせ案内" });
    await disclosure.waitFor();
    assert.match(await disclosure.innerText(), /依頼の第1版/);
    const detailUrl = "**/timeline?before=*&limit=1";
    let reads = 0;
    await page.route(detailUrl, async (route) => {
      reads++;
      if (reads === 1)
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "読み込みに失敗しました" }),
        });
      else await route.continue();
    });
    await disclosure.focus();
    await page.keyboard.press("Enter");
    await history
      .getByRole("alert")
      .filter({ hasText: "納品文書の本文を読み込めませんでした。" })
      .waitFor();
    await history.getByRole("button", { name: "再試行" }).click();
    await history.getByRole("heading", { name: "問い合わせ窓口" }).waitFor();
    assert.equal(reads, 2);
    await history
      .getByRole("button", { name: "本文を Markdown でコピー" })
      .click();
    await page
      .getByText("本文を Markdown でコピーしました", { exact: true })
      .waitFor();
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      body,
    );
    await history.getByText("検証記録", { exact: true }).click();
    assert.match(
      await history.locator(".delivered-proof").innerText(),
      /請求番号と発行日を添えて/,
    );
    assert.ok(
      await history.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
  } finally {
    await browser?.close();
    await app.close();
  }
});
