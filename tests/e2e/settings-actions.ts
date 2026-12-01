import assert from "node:assert/strict";
import type { Page } from "playwright";

export async function saveSettings(page: Page) {
  const response = page.waitForResponse(
    (reply) =>
      reply.request().method() === "PUT" &&
      new URL(reply.url()).pathname === "/api/settings",
  );
  await page.getByRole("button", { name: "設定を保存", exact: true }).click();
  assert.equal((await response).status(), 200);
  // The server can commit before the browser has applied the response and cleared its dirty state.
  await page
    .getByRole("button", { name: "処理中…", exact: true })
    .waitFor({ state: "hidden" });
  await page
    .getByRole("status")
    .filter({ hasText: "保存しました。" })
    .getByRole("button", { name: "通知を閉じる" })
    .click();
}
