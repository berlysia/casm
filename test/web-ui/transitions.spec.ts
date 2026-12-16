import type { Page } from "@playwright/test";
import { append } from "../../src/project/store.ts";
import { acquireKeyedLock } from "../../src/state.ts";
import { expect, test } from "./fixtures.ts";
import { questions, review } from "./seed.ts";

async function holdThread(page: Page, id: string) {
  const response = Promise.withResolvers<void>();
  const path = `/api/p/demo/threads/${id}`;
  await page.route(`**${path}\\?*`, async (route) => {
    await response.promise;
    await route.continue();
  });
  return response.resolve;
}

test("a thread switch selects the new row while keeping the old conversation visible", async ({
  page,
  windowServer,
}) => {
  const release = await holdThread(page, review);
  await page.goto(`/#/p/demo/t/${questions}`);
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  const composer = pane.getByRole("textbox", { name: "スレッドへの発言", exact: true });
  const oldHeading = pane.getByRole("heading", { name: "配色の相談" });
  const nextRow = page.getByRole("link", { name: /配色の変更/ });
  try {
    await expect(oldHeading).toBeVisible();
    await nextRow.click();
    await expect(page).toHaveURL(`${windowServer.origin}/#/p/demo/t/${review}`);
    await expect(nextRow).toHaveAttribute("aria-current", "true");
    await expect(pane).toHaveAttribute("aria-busy", "true");
    await expect(oldHeading).toBeVisible();
    await expect(pane.getByText("見出しの色は？", { exact: true })).toBeVisible();
    await expect(composer).toBeDisabled();
    await expect(pane.getByRole("button", { name: "スレッドに送る" })).toBeDisabled();
    await expect(pane.getByRole("button", { name: "1. 青（推奨）" })).toBeDisabled();
  } finally {
    release();
  }
  await expect(pane.getByRole("heading", { name: "配色の変更" })).toBeVisible();
  await expect(composer).toBeEnabled();
  await pane.getByRole("button", { name: "スレッドの選択を解除" }).click();
  await expect(page).toHaveURL(`${windowServer.origin}/#/p/demo`);
});

test("following a thread hash disables the old thread's close actions until it loads", async ({
  page,
}) => {
  const release = await holdThread(page, questions);
  await page.goto(`/#/p/demo/t/${review}`);
  const pane = page.getByRole("region", { name: "スレッドの会話" });
  const merge = pane.getByRole("button", { name: "納品案を確認", exact: true });
  const close = pane.getByRole("button", { name: /^修正して採用（patched）/ });
  try {
    await pane.getByRole("tab", { name: "採否・終了", exact: true }).click();
    await pane.getByText("その他の結果で閉じる").click();
    await expect(merge).toBeEnabled();
    await expect(close).toBeEnabled();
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

test("a late thread refetch cannot replace the newly selected conversation", async ({
  page,
  windowServer,
}) => {
  const releaseHub = acquireKeyedLock(windowServer.dir, "casm-hub");
  const held = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  const path = `/api/p/demo/threads/${questions}`;
  const endpoint = `**${path}\\?*`;
  let reads = 0;
  try {
    await page.clock.setFixedTime(new Date());
    await page.route("**/api/p/demo/events", (route) => route.fulfill({ status: 204 }));
    await page.addInitScript((threadPath) => {
      // Deliver the late response even when the browser would otherwise abort this fetch.
      const fetch = window.fetch.bind(window);
      window.fetch = (input, init) =>
        fetch(
          input,
          typeof input === "string" && input.split("?")[0] === threadPath
            ? { ...init, signal: null }
            : init,
        );
    }, path);
    await page.route(endpoint, async (route) => {
      if (++reads === 2) {
        held.resolve();
        await hold.promise;
      }
      await route.continue();
    });

    await page.goto(`/#/p/demo/t/${questions}`);
    const pane = page.getByRole("region", { name: "スレッドの会話" });
    await expect(pane.getByRole("heading", { name: "配色の相談" })).toBeVisible();
    const text = "切り替え前のスレッドに届いた返事";
    append(windowServer.dir, "demo", { kind: "post", origin: "agent", thread: questions, text });
    await Promise.all([
      held.promise,
      page.getByRole("button", { name: "最新状態を再取得", exact: true }).click(),
    ]);

    await page.getByRole("link", { name: /配色の変更/ }).click();
    const heading = pane.getByRole("heading", { name: "配色の変更" });
    await expect(heading).toBeVisible();
    const late = page.waitForResponse(endpoint);
    hold.resolve();
    const body = await (await late).json();
    expect(body.events).toEqual(expect.arrayContaining([expect.objectContaining({ text })]));
    await expect(heading).toBeVisible();
    await expect(pane.getByText(text, { exact: true })).toHaveCount(0);
  } finally {
    hold.resolve();
    releaseHub();
  }
});
