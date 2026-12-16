// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
import { test } from "@playwright/test";
import { showInheritedPreview, widths } from "./mechanical-sync-scenes.ts";

for (const width of widths)
  for (const screen of ["decisions", "thread"] as const)
    test(`mechanical sync keeps the ${screen} preview at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await showInheritedPreview(page, screen);
    });
