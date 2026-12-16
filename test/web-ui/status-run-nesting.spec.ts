// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
import { expect, test } from "@playwright/test";
import { stampsAlign } from "./coalesced-status-scenes.ts";
import { aside, expectNested, openNesting, reply, widths } from "./status-run-nesting-scenes.ts";

for (const width of widths) {
  test(`an open run hangs its lines on a rail and folds them away again at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const { pane, toggle } = await openNesting(page);
    await expect(pane.getByText(aside)).toHaveCount(0);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const body = pane.locator(".status-run-body");
    // Opening and closing take a short change of height and opacity.
    await expect(body).toHaveCSS("transition-duration", "0.18s, 0.18s");
    await expectNested(pane);
    await stampsAlign(pane);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    // The lines stay while they fold, then leave.
    await expect(body).toHaveCount(0);
    await expect(pane.getByText(aside)).toHaveCount(0);
    await expect(pane.getByText(reply)).toBeVisible();

    // Opened again, the run reads as before.
    await toggle.click();
    await expectNested(pane);
    await stampsAlign(pane);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });
}

test("with reduced motion a run opens and closes at once", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { pane, toggle } = await openNesting(page);
  await toggle.click();
  const body = pane.locator(".status-run-body");
  await expect(body).toHaveCSS("transition-duration", "0s, 0s");
  await expectNested(pane);
  await toggle.click();
  // Gone well before a fold would end: no lines left behind to fold away.
  await expect(body).toHaveCount(0, { timeout: 120 });
});
