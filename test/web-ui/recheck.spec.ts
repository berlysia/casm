import { test } from "@playwright/test";
import {
  showBusyPreview,
  showRecheck,
  showRecheckCard,
  showRecheckCleared,
  widths,
} from "./recheck-scenes.ts";

test.use({
  browserName: process.env.CASM_TEST_CHROMIUM ? "chromium" : "firefox",
  launchOptions:
    !process.env.CASM_TEST_CHROMIUM && process.env.FIREFOX_BIN
      ? { executablePath: process.env.FIREFOX_BIN }
      : {},
});

const scenes = {
  "an approval sent back to the coordinator stays in the list": showRecheck,
  "the conversation card keeps a recheck and says why": showRecheckCard,
  "a recheck that clears leaves no earlier note or plan behind": showRecheckCleared,
  "a busy session is retried and explained beside the button": showBusyPreview,
};

for (const width of widths)
  for (const [name, show] of Object.entries(scenes))
    test(`${name} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await show(page);
    });
