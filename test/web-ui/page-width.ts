import { expect, type Page } from "@playwright/test";

export async function expectPageFits(page: Page) {
  const { viewport, available, content } = await page.evaluate(() => {
    const root = document.documentElement;
    // A stable scrollbar gutter can reserve space even without a visible scrollbar.
    return {
      viewport: innerWidth,
      available: Math.round(root.getBoundingClientRect().width),
      content: Math.max(root.scrollWidth, document.body.scrollWidth),
    };
  });
  expect(viewport).toBe(page.viewportSize()!.width);
  expect(available).toBeLessThanOrEqual(viewport);
  expect(content).toBe(available);
}
