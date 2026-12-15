import { test } from "@playwright/test";
import { showInheritedPreview, widths } from "./mechanical-sync-scenes.ts";

test.use({
  browserName: process.env.CASM_TEST_CHROMIUM ? "chromium" : "firefox",
  launchOptions:
    !process.env.CASM_TEST_CHROMIUM && process.env.FIREFOX_BIN
      ? { executablePath: process.env.FIREFOX_BIN }
      : {},
});

for (const width of widths)
  for (const screen of ["decisions", "thread"] as const)
    test(`mechanical sync keeps the ${screen} preview at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await showInheritedPreview(page, screen);
    });
