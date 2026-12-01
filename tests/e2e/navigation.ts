import type { Page } from "playwright";

export async function openIndex(page: Page) {
  await page
    .getByRole("navigation", { name: "メインナビゲーション" })
    .getByRole("link", { name: "スレッド", exact: true })
    .click();
}

export async function openThread(page: Page, id: string) {
  await openIndex(page);
  await page.locator(`tr[data-session-id="${id}"]`).getByRole("link").click();
}

export async function newThread(page: Page) {
  await openIndex(page);
  await page
    .getByRole("main")
    .getByRole("button", { name: "スレッドを作成", exact: true })
    .click();
}

export async function returnToSession(page: Page) {
  await page.goBack();
  await page.locator("#message").waitFor();
}
