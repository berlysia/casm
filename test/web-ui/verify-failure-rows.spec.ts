// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
// A failed check with a long reason: at both widths the thread's title stays whole and the
// reason never runs under the number and time or out of its frame (the scenes check the rows).
import { test } from "@playwright/test";
import { showMovedCheck, widths } from "./verify-moved-scenes.ts";
import { showRetriedCheck } from "./verify-retry-scenes.ts";

for (const width of widths) {
  test.describe(`${width}px`, () => {
    test.use({ viewport: { width, height: 844 } });

    test(`a check that failed because the branch moved keeps the title and the time apart at ${width}px`, async ({
      page,
    }) => {
      await showMovedCheck(page);
    });

    test(`a check that timed out keeps the title and the time apart at ${width}px`, async ({
      page,
    }) => {
      await showRetriedCheck(page);
    });
  });
}
