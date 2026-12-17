// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
import { expect, test } from "@playwright/test";
import { expectPageFits } from "./page-width.ts";
import { decoded, openCompare, pictures, shots } from "./approval-compare-scenes.ts";

for (const width of [1440, 390, 320]) {
  test(`the question about a resolved conflict has its pictures beside it at ${width}px`, async ({
    page,
    browser,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const panel = await openCompare(page, await pictures(browser));
    await expectPageFits(page);
    const sheet = panel.getByRole("group", { name: "検査の全体画像" });
    await expect(sheet).toContainText("承認したとき6a08fe85");
    await expect(sheet).toContainText("今934ea7f9");
    // Only the count in the heading differs; its mark is at the top of both pictures.
    await expect(sheet.getByRole("status")).toContainText(/違いは印の 1 か所です（上から \d%）/);
    await decoded(panel);
    const sides = sheet.locator(".shot");
    await expect(sides).toHaveCount(2);
    const [left, right] = [await sides.nth(0).boundingBox(), await sides.nth(1).boundingBox()];
    expect(left!.x + left!.width).toBeLessThanOrEqual(right!.x);
    expect(Math.abs(left!.y - right!.y)).toBeLessThan(1);
    for (const side of await sides.all()) {
      const image = (await side.locator("img").boundingBox())!;
      const mark = (await side.locator(".resolution-marks rect").boundingBox())!;
      expect(mark.y).toBeGreaterThanOrEqual(image.y - 3);
      expect(mark.y + mark.height).toBeLessThan(image.y + image.height * 0.15);
    }

    // A screen taken on one side only says so; identical files are named, not repeated.
    const added = panel.getByRole("group", { name: "list-390" });
    await expect(added).toContainText("この画面の画像はありません");
    await expect(added.locator(".shot")).toHaveCount(1);
    await expect(panel).toContainText("承認したときと同じ画像（1 画面）");
    await expect(panel.getByRole("group", { name: "settings-390" })).toHaveCount(0);

    // Enlarged, the arrows swap the two sides of this pair and name the commit.
    await panel.getByRole("button", { name: "検査の全体画像（今）を拡大" }).click();
    const slides = page.getByRole("dialog");
    await expect(slides.locator("header")).toContainText("今（934ea7f9）");
    await expect(slides).toContainText("2 / 2");
    // At full size the swap keeps the zoom and the place, so a small change can be seen.
    await slides.getByRole("button", { name: "等倍" }).click();
    const stage = slides.locator(".slide-image");
    await expect
      .poll(() => stage.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(40);
    await stage.evaluate((el) => (el.scrollTop = 40));
    await page.keyboard.press("ArrowLeft");
    await expect(slides.locator("header")).toContainText("承認したとき（6a08fe85）");
    await expect(slides).toContainText("1 / 2");
    await expect(stage.locator("img")).toHaveAttribute("alt", "verify-210.png");
    await expect(slides.locator("output")).toHaveText("100%");
    expect(await stage.evaluate((el) => el.scrollTop)).toBe(40);
    await page.keyboard.press("Escape");
    await expect(slides).toHaveCount(0);
  });
}

test("the card tells how to check when pictures cannot answer", async ({ page, browser }) => {
  const shelf = await pictures(browser);
  const [sheet, oneSide, same] = shots;
  await test.step("no saved picture", async () => {
    const panel = await openCompare(page, shelf, []);
    await expect(panel).toContainText("比べられる保存済みの画像がありません");
    await expect(panel.locator("img")).toHaveCount(0);
  });
  for (const [name, pair, text] of [
    ["one side", oneSide!, "前後のどちらかにしか画像がない画面があります"],
    ["identical files", same!, "どれも承認したときと同じ画像です"],
    ["identical pixels", { before: same!.before!, after: same!.after! }, "画素まで同じです"],
    [
      "unreadable",
      { before: sheet!.before!, after: { ...sheet!.after!, path: "t-4a5b6c7d/verify-999.png" } },
      "違う箇所を調べられませんでした",
    ],
  ] as const)
    await test.step(name, async () => {
      await page.unrouteAll();
      await page.goto("about:blank");
      await expect(await openCompare(page, shelf, [pair])).toContainText(text);
    });
});
