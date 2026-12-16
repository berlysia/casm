import { expect, test } from "@playwright/test";
import { project } from "./shot-fixture.ts";
import { decisions, openPreparing, stalled } from "./decision-preparing-scenes.ts";

test.use({
  browserName: process.env.CASM_TEST_CHROMIUM ? "chromium" : "firefox",
  launchOptions:
    !process.env.CASM_TEST_CHROMIUM && process.env.FIREFOX_BIN
      ? { executablePath: process.env.FIREFOX_BIN }
      : {},
  colorScheme: "light",
});

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const)
  test(`approvals still being prepared are a count, with why only for a stalled one at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const region = await openPreparing(page);
    await expect(page.locator(".decision-total")).toContainText("未判断 1 件");
    await expect(region).toContainText("casm が準備中 3 件");
    // Only the stalled one is listed, with its reason and a link to its thread.
    await expect(region.getByRole("listitem")).toHaveCount(1);
    await expect(region).toContainText(stalled.reason);
    await expect(region).not.toContainText("ホスト検査を実行中です");
    await expect(region.getByRole("link", { name: stalled.title })).toHaveAttribute(
      "href",
      new RegExp(`#/p/${project}/t/${stalled.thread}$`),
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });

test("the line stays when nothing else is left to decide", async ({ page }) => {
  const region = await openPreparing(page, {
    ...decisions,
    items: [],
    counts: { ...decisions.counts, delivery: 0, total: 0 },
  });
  await expect(page.getByRole("heading", { name: "すべて判断済み" })).toBeVisible();
  await expect(region).toContainText("casm が準備中 3 件");
});
