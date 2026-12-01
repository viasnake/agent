import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { chromium } from "playwright";
import { appendPost, timelinePageSize } from "../../src/project-timeline.js";
import { ProjectDoc } from "../../src/projects.js";
import { createServer } from "../../src/server.js";
import { fixture } from "../support.js";

test("the files tab retrieves an archived thread's earlier deliveries with their evidence and original downloads", async () => {
  const f = await fixture();
  const { id } = await f.service.create(randomUUID(), "月次報告");
  const { piId } = await f.service.conversation(id);
  const written = "## 初版\n\n確認した内容を記載します。\n";
  const patch = Buffer.from("diff --git a/a b/a\n");
  await f.service.upload(id, randomUUID(), "依頼.txt", Buffer.from("調査依頼"));
  const { path } = await f.runner.call(id, "export_patch", {
    candidate: createHash("sha256").update(patch).digest("hex"),
    data: patch.toString("base64"),
  });
  assert.ok(path);
  await f.service.harness.commit(async (tx) => {
    const p = await tx.doc(ProjectDoc, piId);
    p.revision = 1;
    await appendPost(tx, piId, p, {
      kind: "delivery",
      actor: "lead",
      text: "月次報告の初版",
      deliverable: written,
      detail: "伝票を照合",
    });
    await appendPost(tx, piId, p, {
      kind: "artifact",
      actor: "lead",
      text: "月次集計の修正",
      file: path,
      detail: "検証済みパッチ",
    });
    await appendPost(tx, piId, p, {
      kind: "delivery",
      actor: "lead",
      text: "修正完了",
      detail: "集計結果を照合",
    });
    p.revision++;
    await appendPost(tx, piId, p, {
      kind: "directive",
      actor: "user",
      text: "翌月分も確認",
    });
    for (let i = 0; i < timelinePageSize; i++)
      await appendPost(tx, piId, p, {
        kind: "progress",
        actor: "member",
        text: "翌月分を確認中",
      });
  }, ctx);
  await f.service.updateConversation(id, { archived: true });
  const origin = "http://127.0.0.1:3898";
  f.config.server.origins = [origin];
  const server = await createServer(f.service, resolve("dist/web") + "/");
  await server.listen({ host: "127.0.0.1", port: 3898 });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
    });
    await page.goto(origin + "/?thread=" + id);
    await page.getByRole("tab", { name: "ファイル", exact: true }).click();
    const history = page.getByRole("region", { name: "納品履歴" });
    const record = (text: string) =>
      history.locator(".project-deliverable").filter({ hasText: text });
    const document = record("月次報告の初版");
    await document.locator("summary").first().click();
    assert.equal(await history.locator(".project-deliverable").count(), 2);
    await document.getByRole("heading", { name: "初版" }).waitFor();
    await document.getByText("検証記録", { exact: true }).click();
    await document.getByText("伝票を照合", { exact: true }).waitFor();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      document.getByRole("link", { name: "Markdown を保存" }).click(),
    ]);
    assert.deepEqual(
      await readFile((await download.path())!),
      Buffer.from(written),
    );
    const change = record("月次集計の修正");
    await change.locator("summary").first().click();
    await change.getByText("検証記録", { exact: true }).click();
    await change.getByText("検証済みパッチ", { exact: true }).waitFor();
    const [file] = await Promise.all([
      page.waitForEvent("download"),
      change.getByRole("link", { name: "パッチを保存" }).click(),
    ]);
    assert.deepEqual(await readFile((await file.path())!), patch);
    assert.equal(await record("修正完了").count(), 0);
  } finally {
    await browser.close();
    await server.close();
    await f.service.close();
  }
});
