// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
import { expect, test } from "@playwright/test";
import { base } from "./shot-fixture.ts";
import {
  ask,
  challenge,
  images,
  openDecisionShots,
  plan,
  shelfPictures,
  worker,
} from "./decision-shots-scenes.ts";

test.use({
  colorScheme: "light",
});

const credential = {
  id: "AQ",
  response: { clientDataJSON: "AQ", authenticatorData: "AQ", signature: "AQ" },
};

for (const [width, height] of [
  [1440, 900],
  [320, 740],
  [390, 844],
  [430, 932],
] as const) {
  test(`the delivery card shows the shelf images and approves with a passkey at ${width}px`, async ({
    page,
    browser,
  }) => {
    await page.setViewportSize({ width, height });
    await page.addInitScript(() => {
      Object.defineProperty(navigator.credentials, "get", {
        configurable: true,
        value: async () => {
          const bytes = new Uint8Array([1]).buffer;
          return Object.create(PublicKeyCredential.prototype, {
            id: { value: "AQ" },
            response: {
              value: Object.create(AuthenticatorAssertionResponse.prototype, {
                clientDataJSON: { value: bytes },
                authenticatorData: { value: bytes },
                signature: { value: bytes },
              }),
            },
          });
        },
      });
    });
    const { card } = await openDecisionShots(page, await shelfPictures(browser));

    // The newest four, the latest check first; the rest are in the slides.
    await expect(card.locator(".decision-shot-file")).toHaveText([
      "verify-5157.png",
      "verify-5140.png",
      "settings-after.png",
      "settings-before.png",
    ]);
    await expect(card.locator(".shot").first()).toContainText("最新");
    await expect(card.locator(".shot").nth(1)).not.toContainText("最新");
    await expect(card).toContainText("保存済みの画像（5 件・新しい順）");
    await expect(card).toContainText("拡大すると、残り 1 件も確認できます");
    const columns = await card
      .locator(".decision-shot-grid")
      .evaluate((grid) => getComputedStyle(grid).gridTemplateColumns.split(" ").length);
    expect(columns).toBe(width > 640 ? 4 : 2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

    // Each row names its thread and card with the conversation's id badges, kept on one line.
    const rows = page.locator(".decision-list > li");
    await expect(rows.nth(0).locator(".decision-meta .id-text")).toHaveText([worker]);
    await expect(rows.nth(1).locator(".decision-meta .id-text")).toHaveText([ask.thread!, ask.id]);
    for (const id of await page.locator(".decision-meta .id-text").all()) {
      const box = (await id.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.height).toBeLessThan(28);
    }

    // Zoom stays on the queue: the slides have no conversation pane and step through all five.
    await card.getByRole("button", { name: "verify-5140.png を拡大" }).click();
    const slides = page.getByRole("dialog", { name: "保存済みのファイル" });
    const view = slides.getByRole("region", { name: "スライドショー" });
    await expect(view).toContainText("2 / 5");
    await expect(slides.getByRole("region", { name: "スレッド" })).toHaveCount(0);
    await page.keyboard.press("ArrowLeft");
    await expect(view.locator(".slide-image img")).toHaveAttribute("alt", "verify-5157.png");
    await page.keyboard.press("ArrowLeft");
    await expect(view.locator(".slide-image img")).toHaveAttribute("alt", "settings-dark.png");
    await expect(slides.getByRole("button", { name: "拡大", exact: true })).toBeVisible();
    await expect(slides.getByRole("link", { name: /別タブで開く/ })).toHaveAttribute(
      "href",
      base + "/shelf/" + images[4]!.split("/").map(encodeURIComponent).join("/"),
    );
    const box = (await slides.boundingBox())!;
    expect(box.width).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    await expect(slides).toHaveCount(0);

    // The plan and the passkey approval stay on the card.
    const close = base + "/threads/" + worker + "/close";
    const challenges: unknown[] = [];
    await page.route("**" + close + "-challenge", async (route) => {
      challenges.push(route.request().postDataJSON());
      await route.fulfill({ json: { ...challenge, plan } });
    });
    const approved = Promise.withResolvers<unknown>();
    await page.route("**" + close, async (route) => {
      approved.resolve(route.request().postDataJSON());
      await route.fulfill({ json: { planId: plan.id } });
    });
    await page.getByRole("button", { name: "納品案を確認", exact: true }).click();
    await expect(page.locator(".decision-plan")).toContainText(plan.head);
    await expect(page.locator(".decision-plan")).toContainText("削除するリモートブランチ");
    const approve = page.getByRole("button", { name: "main への取り込みを承認" }).last();
    expect(await approve.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await approve.click();
    expect(await approved.promise).toEqual({ credential });
    expect(challenges).toEqual([
      { verdict: "adopted", merge: true },
      { verdict: "adopted", merge: true, planId: plan.id },
    ]);
  });
}
