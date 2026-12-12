import { returnToSession } from "./navigation.js";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./browser.js";
import { mkdir } from "node:fs/promises";
import { fixture, call, answer, until } from "../fixtures/support.js";

test("saved work credentials reach chat commands and SSH keys can be imported or generated", async () => {
  await using f = await fixture([
    call("bash", { command: 'printf %s "$GH_TOKEN" | sha256sum' }),
    answer("動作を確認しました"),
  ]);
  await withBrowser(f.service, async ({ browser, origin }) => {
    const page = await browser.newPage({
      viewport: { width: 1100, height: 850 },
      colorScheme: "light",
    });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    async function save() {
      const dismiss = page.getByRole("button", { name: "通知を閉じる" });
      if (await dismiss.isVisible()) await dismiss.click();
      const response = page.waitForResponse(
        (r) =>
          r.request().method() === "PUT" &&
          new URL(r.url()).pathname === "/api/settings",
      );
      await page
        .getByRole("button", { name: "設定を保存", exact: true })
        .click();
      assert.equal((await response).status(), 200);
      await page
        .locator(".notification")
        .filter({ hasText: "保存しました。" })
        .waitFor();
    }

    await page.goto(origin);
    await page.getByRole("button", { name: "設定", exact: true }).click();
    await page
      .getByRole("button", { name: "クレデンシャル", exact: true })
      .click();
    await page.getByRole("button", { name: "環境変数を登録" }).click();
    await page.getByLabel("名前", { exact: true }).fill("Git CLI");
    await page.getByRole("button", { name: "環境変数を追加" }).click();
    await page.getByLabel("環境変数名 1", { exact: true }).fill("GH_TOKEN");
    await page
      .getByLabel("環境変数の値 1", { exact: true })
      .fill("browser-private-pat");
    await save();
    await page.getByLabel("名前", { exact: true }).fill("Git PAT");
    await save();
    await page.getByRole("button", { name: "モデル", exact: true }).click();
    await page
      .getByRole("button", { name: "クレデンシャル", exact: true })
      .click();
    assert.equal(
      await page.getByLabel("環境変数の値 1", { exact: true }).inputValue(),
      "browser-private-pat",
    );
    await returnToSession(page);
    await page
      .getByRole("textbox", { name: "メッセージ", exact: true })
      .fill("確認してください");
    await page.getByRole("button", { name: "送る", exact: true }).click();
    const reply = page
      .locator(".assistant-message[data-entry-id] .markdown")
      .getByText("動作を確認しました", { exact: true });
    await reply.waitFor();
    await until(
      async () =>
        (await f.service.sessions.list()).length === 1 &&
        (await f.service.sessions.list())[0]!.status === "idle",
    );
    const session = (await f.service.sessions.list())[0]!;
    const result = (await f.service.history.view(session.id)).transcript
      .flatMap((entry) => entry.messages)
      .find((m) => m.toolName === "bash");
    assert.ok(result && !result.isError);
    assert.equal(
      result.content.trim().split(/\s+/)[0],
      createHash("sha256").update("browser-private-pat").digest("hex"),
    );
    await page.getByRole("button", { name: "設定", exact: true }).click();
    await page
      .getByRole("button", { name: "クレデンシャル", exact: true })
      .click();
    const keyPath = join(f.root, "browser-key");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      keyPath,
    ]);
    await page
      .getByRole("button", { name: "SSH 鍵を登録", exact: true })
      .click();
    const sshCard = page
      .locator("details")
      .filter({ has: page.getByLabel("鍵ファイル", { exact: true }) });
    await sshCard.getByLabel("名前", { exact: true }).fill("Git SSH");
    await sshCard
      .getByLabel("鍵ファイル", { exact: true })
      .setInputFiles(keyPath);
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("textarea")).some((e) =>
        e.value.includes("BEGIN OPENSSH PRIVATE KEY"),
      ),
    );
    await save();
    assert.match(
      await sshCard
        .getByLabel("秘密鍵（パスフレーズなし）", { exact: true })
        .inputValue(),
      /BEGIN OPENSSH PRIVATE KEY/,
    );
    const imported = await sshCard
      .getByLabel("公開鍵", { exact: true })
      .inputValue();
    assert.match(imported, /^ssh-ed25519 /);
    await page
      .getByRole("button", { name: "SSH 鍵を登録", exact: true })
      .click();
    const generatedCard = page.locator("details").filter({
      has: page.getByRole("checkbox", {
        name: "新しい鍵を生成",
        exact: true,
      }),
    });
    await generatedCard
      .getByLabel("名前", { exact: true })
      .fill("Generated SSH");
    await page
      .getByRole("checkbox", { name: "新しい鍵を生成", exact: true })
      .check();
    await save();
    const generated = await page
      .locator("details")
      .filter({ hasText: "Generated SSH" })
      .getByLabel("公開鍵", { exact: true })
      .inputValue();
    assert.match(generated, /^ssh-ed25519 /);
    assert.notEqual(generated.split(" ")[1], imported.split(" ")[1]);
    await mkdir("test-results", { recursive: true });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({
        path: `test-results/credentials-${colorScheme}.png`,
      });
    }
    await returnToSession(page);
    await page.reload();
    // Select the saved session after a full browser reload.
    await page
      .getByRole("button", { name: /確認してください/ })
      .first()
      .click();
    await reply.waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: "test-results/credentials-mobile.png" });
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    assert.deepEqual(errors, []);
  });
});
