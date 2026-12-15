import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { openCoordinator, positions, sceneSheet } from "./working-slot-scenes.ts";

test.use({
  browserName: process.env.CASM_TEST_CHROMIUM ? "chromium" : "firefox",
  launchOptions:
    !process.env.CASM_TEST_CHROMIUM && process.env.FIREFOX_BIN
      ? { executablePath: process.env.FIREFOX_BIN }
      : {},
  locale: "ja-JP",
});

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  test(`the working strip keeps the conversation and composer in place at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const { finish } = await openCoordinator(page, true);
    const pane = page.locator(".pane-main");
    const strip = pane.locator(".working");
    await expect(strip.locator(".working-text")).toHaveText("調整役が作業中…");
    // The declared step names the work; the strip stays one line however long it is.
    await expect(strip.locator(".working-now")).toHaveText("作業中の表示を最下部の帯に移す");
    // A running turn alone adds no bar above the conversation; the strip offers the interruption.
    await expect(pane.locator(".coordinator-status")).toHaveCount(0);
    await expect(strip.getByRole("button", { name: "割り込む" })).toBeVisible();
    const slot = await pane.locator(".working-slot").boundingBox();
    const line = await strip.locator(".working-text").boundingBox();
    expect(line!.height).toBeLessThanOrEqual(slot!.height);
    const working = await positions(page);

    // The log opens over the conversation, so nothing below or above it moves.
    await strip.getByRole("button", { name: /作業ログ/ }).click();
    const panel = pane.locator(".working-panel");
    await expect(panel.getByText("pnpm exec playwright test", { exact: false })).toBeVisible();
    await expect(panel.locator(".progress-doing")).toHaveText(/作業中の表示を最下部の帯に移す/);
    expect(await positions(page)).toEqual(working);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();

    finish();
    await expect(strip).toHaveCount(0);
    await expect(pane.locator(".working-slot")).toHaveAttribute("data-working", "false");
    expect(await positions(page)).toEqual(working);
  });
}

test("one picture holds every working strip scene", async ({ browser }) => {
  test.slow(); // Opens a page for each scene.
  const sheet = await sceneSheet(browser);
  // The hub keeps one PNG of at most 8 MiB per check.
  expect(sheet.length).toBeLessThan(8 * 1024 * 1024);
  // A file path outside the repository, to look at the picture by hand.
  if (process.env.CASM_CAPTURE_WORKING_SLOT)
    await writeFile(process.env.CASM_CAPTURE_WORKING_SLOT, sheet);
});
