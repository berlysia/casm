// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
import { expect, test } from "@playwright/test";
import { eventPage } from "../../src/project/web/history.ts";
import { aside, openConversation, replies, stampsAlign, widths } from "./coalesced-status-scenes.ts";
import { event, openStatusRuns, response, thread } from "./shot-fixture.ts";

for (const width of widths) {
  test(`neighbouring status lines fold to one and open in place at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const pane = await openConversation(page);
    const toggles = pane.locator(".status-run-toggle");
    const folded = toggles.nth(2);
    await expect(folded).toHaveAttribute("aria-expanded", "false");
    await expect(folded).toContainText("経過 4 件");
    for (const count of ["失敗 1", "確認待ち 1", "完了 1", "通過 1"])
      await expect(folded).toContainText(count);
    // The replies, the refused instruction and a status line on its own keep their rows.
    for (const text of replies) await expect(pane.getByText(text)).toBeVisible();
    await expect(pane.getByText(/受理されませんでした/)).toBeVisible();
    await expect(pane.locator('[data-seq="11"]')).toBeVisible();
    await expect(pane.locator('[data-seq="16"]')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

    await folded.click();
    await expect(folded).toHaveAttribute("aria-expanded", "true");
    for (const seq of [13, 14, 15, 16])
      await expect(pane.locator(`[data-seq="${seq}"]`)).toBeVisible();
    await expect(pane.locator('[data-seq="19"]')).toHaveCount(0);
    await folded.click();
    await expect(pane.locator('[data-seq="16"]')).toHaveCount(0);

    // Words that were no reply keep one folded line that says so.
    const note = pane.locator('[data-seq="21"] details');
    await expect(note.locator("summary")).toContainText("調整役の返信ではない発言");
    await expect(note.getByText(aside)).toBeHidden();
    await note.locator("summary").click();
    await expect(note.getByText(aside)).toBeVisible();

    await pane.getByRole("checkbox", { name: "詳細ログを表示" }).check();
    await expect(toggles).toHaveCount(0);
    await expect(pane.locator('[data-seq="16"]')).toBeVisible();
  });
}

for (const width of [1800, ...widths]) {
  test(`times line up at the right end whatever the text at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const pane = await openConversation(page);
    await stampsAlign(pane);
    await openStatusRuns(pane);
    await stampsAlign(pane);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });
}

test("a link to a folded status line opens its run", async ({ page }) => {
  const pane = await openConversation(page, "?seq=14");
  await expect(pane.locator('[data-seq="14"]')).toBeInViewport();
  await expect(pane.locator('.status-run-toggle[aria-expanded="true"]')).toHaveCount(1);
});

test("a newest page of status lines still opens with the last reply", async ({ page }) => {
  const logs = [
    event(1, "message", { origin: "human", text: "状況を教えてください。" }),
    event(2, "reply", { text: "検査の結果を待っています。" }),
    ...Array.from({ length: 80 }, (_, i) =>
      event(101 + i, "verify.finished", { origin: "hub", about: "t-7c31d0a2", ok: true }),
    ),
  ];
  await openConversation(page);
  // Registered after the fixture's own route, so it answers first.
  await page.route(/\/threads\/coord(\/events)?\?/, (route) => {
    const url = new URL(route.request().url());
    const slice = eventPage(logs, url.searchParams);
    return route.fulfill({
      json: url.pathname.endsWith("/events")
        ? slice
        : { ...response(thread("coord", "調整役", "idle"), slice.events), ...slice },
    });
  });
  await page.reload();
  const pane = page.locator(".pane-main");
  await expect(pane.getByText("検査の結果を待っています。")).toBeInViewport();
  // 80 results and the three threads of the fixture.
  await expect(pane.locator(".status-run-toggle").last()).toContainText("経過 83 件");
});
