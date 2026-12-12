import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { withBrowser } from "./browser.js";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { call, fixture, until } from "../fixtures/support.js";

test("the conversation displays live command output and submits a choice without discarding a draft", async () => {
  let resumes = 0;
  await using f = await fixture([
    call("bash_start", {
      command:
        "echo first-log; while [ ! -f attachments/release ]; do sleep .1; done; echo later-log; exec sleep 30",
    }),
    async () => {
      await until(
        async () =>
          (await f.service.history.view(id)).command?.output.includes(
            "later-log",
          ) === true,
      );
      await until(async () => allowQuestion);
      return fauxAssistantMessage(
        fauxToolCall("request_user_input", {
          question: "どちらを使いますか？",
          options: ["現在のブランチ", "指定のブランチ"],
        }),
        { stopReason: "toolUse" },
      );
    },
    () => {
      resumes++;
      return fauxAssistantMessage("選択を受け取りました。");
    },
  ]);
  let allowQuestion = false;
  const { id } = await f.service.sessions.create(
    randomUUID(),
    "Interactive tools",
  );
  await withBrowser(f.service, async ({ browser, origin, cleanup }) => {
    cleanup.defer(() => {
      allowQuestion = true;
    });
    const page = await browser.newPage({ colorScheme: "dark" });
    await page.goto(origin);
    const session = page.locator(
      `[data-session-id="${id}"] .conversation-item`,
    );
    await session.click();
    const composer = page.locator("#message");
    await composer.fill("始めてください");
    await page.locator("#send").click();
    const disclosure = page.getByText("コマンドの途中出力", { exact: true });
    const preview = page
      .locator("details[open]", { has: disclosure })
      .locator("pre");
    await disclosure.click();
    await preview.filter({ hasText: /^first-log\s*$/ }).waitFor();
    await writeFile(
      join(f.root, "work/conversations", id, "attachments/release"),
      "",
    );
    await preview.filter({ hasText: "later-log" }).waitFor();
    allowQuestion = true;
    const question = page.getByRole("group", {
      name: "どちらを使いますか？",
      exact: true,
    });
    const choose = question.getByRole("radio", {
      name: "指定のブランチ",
      exact: true,
    });
    await choose.waitFor();
    assert.equal((await f.service.history.view(id)).command, undefined);
    assert.equal(
      await page.getByText("コマンドの途中出力", { exact: true }).count(),
      0,
    );
    await composer.fill("まだ送らない下書き");
    await page.reload();
    await session.click();
    const submit = page.getByRole("button", {
      name: "回答を送信",
      exact: true,
    });
    const original = question.getByRole("radio", {
      name: "現在のブランチ",
      exact: true,
    });
    const submissions: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    await page.route("**/choices", async (route) => {
      submissions.push(route.request().postData()!);
      if (submissions.length === 1) {
        await route.fulfill({
          status: 503,
          json: { error: "回答を送信できませんでした" },
        });
      } else {
        await gate;
        await route.continue();
      }
    });
    try {
      await choose.waitFor();
      assert.equal(await submit.isDisabled(), true);
      assert.equal(await question.locator(":checked").count(), 0);
      await original.press("Space");
      await original.press("ArrowDown");
      assert.equal(await choose.isChecked(), true);
      assert.equal(await original.isChecked(), false);
      assert.deepEqual(submissions, []);
      assert.equal(resumes, 0);
      await submit.press("Enter");
      await page
        .getByRole("alert")
        .filter({ hasText: "回答を送信できませんでした" })
        .first()
        .waitFor();
      assert.equal(await choose.isChecked(), true);
      assert.equal(await composer.inputValue(), "まだ送らない下書き");
      await submit.press("Enter");
      await until(async () => submissions.length === 2);
      assert.equal(
        await page
          .locator("form")
          .filter({ has: question })
          .getByRole("button", { name: "送信中…", exact: true })
          .isDisabled(),
        true,
      );
      await page.keyboard.press("Enter");
      assert.deepEqual(
        JSON.parse(submissions[1]!),
        JSON.parse(submissions[0]!),
      );
    } finally {
      release();
    }
    await page.getByText("選択を受け取りました。", { exact: true }).waitFor();
    assert.equal(
      await page.getByText("選択：指定のブランチ", { exact: true }).count(),
      1,
    );
    assert.equal(await composer.inputValue(), "まだ送らない下書き");
    assert.equal(await choose.count(), 0);
    assert.equal(resumes, 1);
    assert.equal(submissions.length, 2);
  });
});
