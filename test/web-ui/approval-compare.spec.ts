// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
import { expect, test, type Page } from "@playwright/test";
import { expectPageFits } from "./page-width.ts";
import type { Resolution } from "../../src/project/types.ts";
import { decoded, openCompare, pictures, shots } from "./approval-compare-scenes.ts";

// Whether a screenshot holds the marks' colour: strong in red, weak in blue.
const amber = (page: Page, png: Buffer) =>
  page.evaluate(async (data) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i]! - pixels[i + 2]! > 100) return true;
    return false;
  }, png.toString("base64"));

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
      const mark = (await side.locator(".difference-marks rect").boundingBox())!;
      expect(mark.y).toBeGreaterThanOrEqual(image.y - 3);
      expect(mark.y + mark.height).toBeLessThan(image.y + image.height * 0.15);
    }

    // A tall picture is shrunk whole, so a mark at its very bottom shows on both sides.
    const long = panel.getByRole("group", { name: "long-page" });
    await expect(long.getByRole("status")).toContainText(/上から (98|99|100)%/);
    const tall = long.locator(".shot");
    await expect(tall).toHaveCount(2);
    for (const side of await tall.all()) {
      const frame = (await side.boundingBox())!;
      const image = (await side.locator("img").boundingBox())!;
      const mark = (await side.locator(".difference-marks rect").boundingBox())!;
      expect(image.height / image.width).toBeCloseTo(5, 0);
      expect(image.y + image.height).toBeLessThanOrEqual(frame.y + frame.height + 1);
      expect(mark.y).toBeGreaterThan(image.y + image.height * 0.9);
      expect(mark.y).toBeLessThan(frame.y + frame.height);
      // The page really paints the mark there: its colour is in the last rows of the frame.
      const strip = await page.screenshot({
        clip: { x: frame.x, y: frame.y + frame.height - 8, width: frame.width, height: 8 },
        fullPage: true,
      });
      expect(await amber(page, strip)).toBe(true);
    }
    await long.getByRole("button", { name: "long-page（今）を拡大" }).click();
    const enlarged = page.getByRole("dialog");
    const large = enlarged.locator(".slide-image");
    for (const name of ["verify-240-long-page.png", "verify-210-long-page.png"]) {
      await expect(large.locator("img")).toHaveAttribute("alt", name);
      // The width is set once the picture has loaded and been fitted to the stage.
      await expect(large.locator("img")).toHaveAttribute("width", /^\d+$/);
      const mark = (await large.locator(".difference-marks rect").boundingBox())!;
      const image = (await large.locator("img").boundingBox())!;
      const stage = (await large.boundingBox())!;
      expect(mark.y).toBeGreaterThan(image.y + image.height * 0.9);
      expect(mark.y).toBeLessThan(stage.y + stage.height);
      await page.keyboard.press("ArrowLeft");
    }
    await page.keyboard.press("Escape");
    await expect(enlarged).toHaveCount(0);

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

test("a comparison recorded without its commits still opens", async ({ page, browser }) => {
  const recorded = { from: undefined, head: undefined } as unknown as Partial<Resolution>;
  const panel = await openCompare(page, await pictures(browser), shots, recorded);
  const sheet = panel.getByRole("group", { name: "検査の全体画像" });
  await expect(sheet.locator(".shot")).toHaveCount(2);
  await expect(sheet.locator("code")).toHaveCount(0);
  await sheet.getByRole("button", { name: "検査の全体画像（今）を拡大" }).click();
  await expect(page.getByRole("dialog").locator("header")).toContainText("今　verify-240.png");
});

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
