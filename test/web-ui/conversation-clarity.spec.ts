import { writeFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  name,
  openScene,
  runningId,
  runningTitle,
  sceneSheet,
  waitingTitle,
} from "./conversation-clarity-scenes.ts";
import { shots } from "./shot-fixture.ts";

test.use({
  browserName: process.env.CASM_TEST_CHROMIUM ? "chromium" : "firefox",
  launchOptions:
    !process.env.CASM_TEST_CHROMIUM && process.env.FIREFOX_BIN
      ? { executablePath: process.env.FIREFOX_BIN }
      : {},
  colorScheme: "light",
});

async function fits(page: Page) {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(0);
}

async function shown(locator: Locator) {
  await expect(locator).toBeVisible();
  expect(
    await locator.evaluate(
      (el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1,
    ),
    locator.toString(),
  ).toBe(true);
}

async function apart(locators: Locator[]) {
  const boxes = await Promise.all(locators.map((locator) => locator.boundingBox()));
  for (const [i, box] of boxes.entries())
    if (i) expect(boxes[i - 1]!.x + boxes[i - 1]!.width).toBeLessThanOrEqual(box!.x + 0.5);
}

for (const width of [1440, 390]) {
  test(`the conversation tells who works on what at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await openScene(page);
    const main = page.getByRole("region", { name: "調整役との会話" });
    const row = (title: string) => main.locator(".thread-start").filter({ hasText: title });
    await expect(row(runningTitle).locator(".badge")).toHaveText("作業中");
    await expect(row(waitingTitle).locator(".badge")).toHaveText("開始待ち");
    for (const title of [runningTitle, waitingTitle]) {
      const body = row(title).locator(".thread-start-row");
      await shown(body.locator(".badge"));
      await apart([body.locator(".sys-text"), body.locator(".badge"), body.locator("time")]);
      expect((await body.locator(".thread-start-title").boundingBox())!.width).toBeGreaterThan(60);
    }
    await expect(main.locator(".chat")).not.toContainText("thread.created");

    const notes = [
      [main.locator('[data-card="c-8"] .card-note'), "調整役が"],
      [main.locator('[data-card="c-9"] .card-note'), "スレッドが"],
    ] as const;
    for (const [note, asker] of notes) {
      await expect(note).toContainText(asker + "その答えに合わせてやり直します");
      // Measure the last line: it must hold more than a stray character or two.
      const last = await note.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return [...range.getClientRects()].at(-1)!.width;
      });
      expect(last).toBeGreaterThan(40);
    }

    const ids = main.locator(".id-text");
    expect(await ids.count()).toBeGreaterThan(5);
    for (const id of await ids.all())
      expect(await id.evaluate((el) => el.getClientRects().length)).toBe(1);
    await fits(page);
  });

  test(`the header and tabs identify the project and thread at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await openScene(page, "/t/" + runningId);
    const crumbs = page.getByRole("navigation", { name: "現在位置" });
    await shown(crumbs.getByRole("link", { name }));
    await expect(crumbs.getByText(runningTitle, { exact: true })).toBeVisible();
    await apart([crumbs, page.locator(".header-actions")]);
    if (width === 390) {
      const tabs = page.getByRole("tablist", { name: "表示する欄" });
      for (const label of ["調整役", "スレッド一覧", runningTitle])
        await shown(tabs.getByRole("tab", { name: label }).locator("> span").first());
    }
    const sub = page.getByRole("region", { name: "スレッドの会話" });
    await expect(sub.getByText("作業の起点を決めました: main")).toBeVisible();
    await expect(sub.getByText("作業を開始しました")).toBeVisible();
    await expect(sub.locator(".chat")).not.toContainText(/thread\.\w+/);
    await fits(page);
  });
}

test("one picture holds every scene", async ({ browser }) => {
  test.slow(); // Opens a page for each scene.
  const sheet = await sceneSheet(browser);
  // The hub keeps one PNG of at most 8 MiB per check.
  expect(sheet.length).toBeLessThan(8 * 1024 * 1024);
  if (process.env.CASM_CAPTURE_CLARITY)
    await writeFile(new URL("conversation-clarity.png", shots), sheet);
});
