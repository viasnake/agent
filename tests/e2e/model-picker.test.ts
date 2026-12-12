import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "../../src/server.js";
import { answer, fixture } from "../support.js";

test("model search focuses immediately and recent choices follow the user across sessions", async () => {
  const f = await fixture([], {
    modelCatalog: async (connection) => [
      "gpt-4.1",
      "gpt-4.1-mini",
      ...(connection.id === primary ? ["faux-1"] : []),
    ],
  });
  const primary = randomUUID();
  const secondary = randomUUID();
  const settings = {
    revision: f.service.management().revision,
    models: [
      {
        id: primary,
        provider: "openai",
        name: "Primary",
        key: "fixture-primary-key",
      },
      {
        id: secondary,
        provider: "openai",
        name: "Secondary",
        key: "fixture-secondary-key",
      },
    ],
    defaultModel: primary,
    mcp: [],
    instructions: "",
    limits: { modelRequests: 5, runSeconds: 60, commandSeconds: 10 },
  };
  await f.service.saveSettings(settings);
  await f.service.create(
    randomUUID(),
    "保存済みセッション",
    primary,
    "gpt-4.1-mini",
  );
  const probe = await createServer(f.service);
  const origin = await probe.listen({ host: "127.0.0.1", port: 0 });
  await probe.close();
  f.config.server.origins = [origin];
  const server = await createServer(f.service, resolve("dist/web") + "/");
  await server.listen({
    host: "127.0.0.1",
    port: Number(new URL(origin).port),
  });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  const page = await browser.newPage();
  const picker = page.getByRole("button", { name: "使用するモデル" });
  const search = page.getByRole("searchbox", { name: "モデルを検索" });
  const recent = page.getByRole("group", { name: "最近選択したモデル" });
  const effort = page.getByRole("combobox", { name: "推論強度" });
  const apply = page.getByRole("button", { name: "適用", exact: true });
  async function applySelection() {
    const saved = page.waitForResponse((r) => r.request().method() === "PUT");
    await apply.click();
    assert.equal((await saved).status(), 200);
  }
  function option(group: string, name: string) {
    return page
      .getByRole("group", { name: group, exact: true })
      .getByRole("button", { name, exact: true });
  }
  async function choose(group: string, name: string) {
    await picker.click();
    await option(group, name).click();
    await applySelection();
  }
  async function assertRecent(names: string[]) {
    assert.deepEqual(
      (await recent.getByRole("button").allInnerTexts()).map((text) =>
        text.replace(/\s+/g, " ").trim(),
      ),
      names,
    );
  }
  try {
    await page.goto(origin);
    await picker.filter({ hasText: "gpt-4.1" }).click();
    assert.equal(
      await search.evaluate((input) => input === document.activeElement),
      true,
    );
    await page.keyboard.type("Secondary");
    assert.equal(await search.inputValue(), "Secondary");
    await search.clear();
    await page.keyboard.press("Escape");
    assert.equal(
      await picker.evaluate((button) => button === document.activeElement),
      true,
    );

    await choose("Primary", "gpt-4.1-mini");
    await choose("Secondary", "gpt-4.1");
    await choose("Secondary", "gpt-4.1-mini");
    await choose("Primary", "gpt-4.1");
    await picker.click();
    await assertRecent([
      "gpt-4.1 Primary",
      "gpt-4.1-mini Secondary",
      "gpt-4.1 Secondary",
    ]);
    await search.press("ArrowDown");
    assert.equal(
      await recent
        .getByRole("button")
        .first()
        .evaluate((option) => option === document.activeElement),
      true,
    );
    assert.equal(
      await page
        .getByRole("group", { name: "モデル一覧", exact: true })
        .getByRole("button")
        .count(),
      5,
    );
    // Measure in the same turn as native close, before React unmounts the portal.
    assert.equal(
      await page
        .locator("dialog[open]")
        .evaluate((dialog: HTMLDialogElement) => {
          dialog.close();
          return document.documentElement.scrollHeight <= innerHeight;
        }),
      true,
      "the closed picker must not extend the page",
    );

    await page
      .getByRole("button", { name: "保存済みセッション", exact: true })
      .click();
    await picker.filter({ hasText: "gpt-4.1-mini" }).waitFor();
    await choose("最近選択したモデル", "gpt-4.1-mini Secondary");
    await page.reload();
    await page
      .getByRole("button", { name: "新しいチャット", exact: true })
      .click();
    await picker.filter({ hasText: "gpt-4.1-mini" }).click();
    await assertRecent([
      "gpt-4.1-mini Secondary",
      "gpt-4.1 Primary",
      "gpt-4.1 Secondary",
    ]);
    assert.equal(
      await recent.getByRole("button").first().getAttribute("aria-pressed"),
      "true",
    );
    await page.keyboard.press("Escape");
    f.faux.setResponses([answer("選択したモデルで完了")]);
    await page.locator("#message").fill("新しいセッションを作成");
    await page.locator("#send").click();
    await page.getByText("選択したモデルで完了", { exact: true }).waitFor();
    const created = (await f.service.list()).find(
      (session) => session.title === "新しいセッションを作成",
    );
    assert.equal(created?.modelConfigId, secondary);
    assert.equal(created?.model, "gpt-4.1-mini");

    await f.service.saveSettings({
      ...settings,
      revision: f.service.management().revision,
      models: settings.models.slice(0, 1),
    });
    await page.reload();
    await page
      .getByRole("button", { name: "新しいチャット", exact: true })
      .click();
    await picker.filter({ hasText: "gpt-4.1" }).click();
    await assertRecent(["gpt-4.1 Primary"]);
    assert.equal(
      await recent.getByRole("button").first().getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(await effort.count(), 0);
    const supported = option("Primary", "faux-1");
    await supported.click();
    await effort.selectOption("high");
    await page.getByRole("button", { name: "キャンセル", exact: true }).click();
    await picker.click();
    assert.equal(await effort.count(), 0);
    assert.equal(await supported.getAttribute("aria-pressed"), "false");
    await supported.click();
    assert.equal(await effort.inputValue(), "");
    await effort.selectOption("high");
    await applySelection();
    await page.reload();
    await picker.filter({ hasText: "high" }).click();
    assert.equal(await effort.inputValue(), "high");
    await page.keyboard.press("Escape");
    f.faux.setResponses([answer("確認しました")]);
    await page.locator("#message").fill("強度の確認");
    await page.locator("#send").click();
    await page.getByText("確認しました", { exact: true }).waitFor();
    const session = (await f.service.list()).find(
      (s) => s.title === "強度の確認",
    )!;
    assert.equal(session.effort, "high");
    await picker.click();
    await effort.selectOption("low");
    await applySelection();
    assert.equal((await f.service.conversation(session.id)).effort, "low");
    const info = page
      .locator("details")
      .filter({ has: page.locator('summary[aria-label="回答の情報"]') })
      .last();
    const usedModel = info.getByText("faux-1", { exact: true });
    const usedEffort = info.getByText("high", { exact: true });
    assert.equal(await usedModel.isVisible(), false);
    await info.locator(":scope > summary").press("Enter");
    await usedModel.waitFor();
    await usedEffort.waitFor();
    await picker.click();
    await option("最近選択したモデル", "gpt-4.1 Primary").click();
    assert.equal(await effort.count(), 0);
    await applySelection();
    assert.equal((await f.service.conversation(session.id)).effort, undefined);
  } finally {
    await browser.close();
    await server.close();
    await f.service.close();
    await rm(f.root, { recursive: true, force: true });
  }
});
