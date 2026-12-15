import { test } from "@playwright/test";
import { showBusyPreview, showRecheck, widths } from "./recheck-scenes.ts";

test.use({
  browserName: process.env.CASM_TEST_CHROMIUM ? "chromium" : "firefox",
  launchOptions:
    !process.env.CASM_TEST_CHROMIUM && process.env.FIREFOX_BIN
      ? { executablePath: process.env.FIREFOX_BIN }
      : {},
});

for (const width of widths) {
  test(`an approval sent back to the coordinator stays in the list at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await showRecheck(page);
  });
  test(`a busy session is retried and explained beside the button at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await showBusyPreview(page);
  });
}
