import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "../../src/server.js";
import { answer, call, fixture } from "../support.js";

test("a thread draft opens at the top, keeps its contents across tabs and receives authored replies", async () => {
  const title = "問い合わせ窓口の受付時間";
  const first = "問い合わせ窓口の受付時間を確認してください。";
  const followup = "祝日の受付時間も追記してください。";
  const question = "案内文をどこに掲載しますか？";
  const f = await fixture([
    answer("受付時間は平日の9時から17時までです。"),
    answer("土日祝日は休業です。案内文に追記しました。"),
    call("request_user_input", { question, options: ["サイト", "メール"] }),
    answer("お知らせ欄に合わせて案内を確認しました。"),
  ]);
  const origin = "http://127.0.0.1:3897";
  f.config.server.origins = [origin];
  const server = await createServer(f.service, resolve("dist/web") + "/");
  await server.listen({ host: "127.0.0.1", port: 3897 });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({
      viewport: { width: 1320, height: 900 },
      colorScheme: "light",
      reducedMotion: "reduce",
    });
    await mkdir("test-results", { recursive: true });
    await page.goto(origin + "/?view=threads");
    const compose = page
      .getByRole("main")
      .getByRole("button", { name: "スレッドを作成", exact: true });
    await compose.click();
    const body = page.getByRole("textbox", { name: "依頼内容", exact: true });
    const subject = page.getByRole("textbox", { name: /件名/ });
    await subject.fill(title);
    const submit = page.getByRole("button", { name: "投稿する", exact: true });
    await body.fill(first);
    await page.getByRole("tab", { name: "ファイル", exact: true }).click();
    await page.getByRole("tab", { name: "スレッド", exact: true }).click();
    assert.equal(await body.inputValue(), first);
    assert.equal(await subject.inputValue(), title);
    assert.equal(await page.getByRole("tab", { name: "使用量" }).count(), 0);
    for (const [width, height] of [
      [1320, 900],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      const bounds = await body.boundingBox();
      assert.ok(bounds && bounds.y < height / 3 && bounds.height >= 125);
      const button = await submit.boundingBox();
      assert.ok(button && button.x >= 0 && button.x + button.width <= width);
      assert.ok(button.y + button.height <= height);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path:
          width === 1320
            ? "test-results/forum-compose.png"
            : "test-results/forum-compose-mobile.png",
      });
    }
    // The service commits the topic, but the browser loses the create response.
    await page.route("**/api/conversations", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.fetch();
      await route.abort("failed");
    });
    await submit.click();
    await page.locator("#error").waitFor();
    await page.unroute("**/api/conversations");
    await page.reload();
    assert.equal(await subject.inputValue(), title);
    assert.equal(await body.inputValue(), first);
    await submit.click();
    const posts = page.locator("#transcript .message[data-entry-id]");
    const latest = page.getByText(
      "土日祝日は休業です。案内文に追記しました。",
      { exact: true },
    );
    await posts
      .nth(1)
      .getByText("受付時間は平日の9時から17時までです。", { exact: true })
      .waitFor();
    await page
      .getByRole("textbox", { name: "返信", exact: true })
      .fill(followup);
    await page.getByRole("button", { name: "返信する", exact: true }).click();
    await latest.waitFor();
    assert.deepEqual(
      await posts.locator(".forum-byline strong").allTextContents(),
      ["あなた", "主担当", "あなた", "主担当"],
    );
    assert.equal(await posts.locator("time[datetime]").count(), 4);
    assert.ok(
      await posts.first().getByText(first, { exact: true }).isVisible(),
    );
    await page.setViewportSize({ width: 1320, height: 900 });
    await page.screenshot({ path: "test-results/forum-replies.png" });
    await page
      .getByRole("link", { name: "スレッド一覧に戻る", exact: true })
      .click();
    assert.equal(
      (await f.service.list()).filter((row) => row.title === title).length,
      1,
    );
    await page.getByRole("link", { name: title, exact: true }).click();
    await latest.waitFor();
    await page
      .getByRole("link", { name: "スレッド一覧に戻る", exact: true })
      .click();
    await compose.click();
    assert.equal(await subject.inputValue(), "");
    const autoTitle = "案内文の表記をもう一度確認してください。";
    await body.fill(autoTitle);
    await body.press("Control+Enter");
    await page.getByRole("heading", { name: autoTitle, exact: true }).waitFor();
    const choices = page.getByRole("group", { name: question, exact: true });
    await choices.waitFor();
    const id = new URL(page.url()).searchParams.get("thread")!;
    const before = await f.service.view(id);
    assert.equal(before.project?.hasTeamPosts, false);
    assert.ok(before.question);
    await page.getByRole("link", { name: "スレッド一覧に戻る" }).click();
    await page.getByRole("button", { name: "回答待ち 1" }).click();
    await page.getByRole("link", { name: autoTitle, exact: true }).click();
    await choices.getByRole("button", { name: "自由回答" }).click();
    const reply = "社内ポータルのお知らせ欄です";
    await page.getByRole("textbox", { name: "質問への回答" }).fill(reply);
    await page.getByRole("button", { name: "回答を送信" }).click();
    await page
      .getByText("お知らせ欄に合わせて案内を確認しました。", { exact: true })
      .waitFor();
    const after = await f.service.view(id);
    assert.equal(after.project?.revision, before.project.revision);
    assert.equal(after.question, undefined);
    const decisions = after.timeline!.posts.filter(
      (post) => post.kind === "decision",
    );
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0]!.questionId, before.question.entryId);
    assert.equal(decisions[0]!.text, "回答：" + reply);
  } finally {
    await browser.close();
    await server.close();
    await f.service.close();
  }
});
