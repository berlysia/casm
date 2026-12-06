import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { questions, review } from "./seed.ts";

async function holdThread(page: Page, id: string) {
  const response = Promise.withResolvers<void>();
  const path = `/api/p/demo/threads/${id}`;
  await page.route(`**${path}`, async (route) => {
    await response.promise;
    await route.continue();
  });
  return response.resolve;
}

test("a thread switch selects the new row while keeping the old conversation visible", async ({
  page,
}) => {
  const release = await holdThread(page, review);
  await page.goto(`/#/p/demo/t/${questions}`);
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  const oldHeading = pane.getByRole("heading", { name: "配色の相談" });
  const nextRow = page.getByRole("link", { name: /配色の変更/ });
  try {
    await expect(oldHeading).toBeVisible();
    await nextRow.click();
    await expect(nextRow).toHaveAttribute("aria-current", "true");
    await expect(pane).toHaveAttribute("aria-busy", "true");
    await expect(oldHeading).toBeVisible();
    await expect(pane.getByText("見出しの色は？", { exact: true })).toBeVisible();
    await expect(pane.getByRole("textbox")).toBeDisabled();
    await expect(pane.getByRole("button", { name: "スレッドに送る" })).toBeDisabled();
    await expect(pane.getByRole("button", { name: "1. 青（推奨）" })).toBeDisabled();
  } finally {
    release();
  }
  await expect(pane.getByRole("heading", { name: "配色の変更" })).toBeVisible();
  await expect(pane.getByRole("textbox")).toBeEnabled();
});

test("following a thread hash disables the old thread's close actions until it loads", async ({
  page,
}) => {
  const release = await holdThread(page, questions);
  await page.goto(`/#/p/demo/t/${review}`);
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  const merge = pane.getByRole("button", { name: "取り込んで閉じる" });
  const close = pane.getByRole("button", { name: /^採用（adopted）/ });
  try {
    await pane.getByRole("tab", { name: "閉じる", exact: true }).click();
    await expect(merge).toBeEnabled();
    await page.evaluate((thread) => {
      location.hash = `#/p/demo/t/${thread}`;
    }, questions);
    await expect(pane.getByRole("heading", { name: "配色の変更" })).toBeVisible();
    await expect(merge).toBeDisabled();
    await expect(close).toBeDisabled();
  } finally {
    release();
  }
  await expect(pane.getByRole("heading", { name: "配色の相談" })).toBeVisible();
});
