import type { Locator } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { questions } from "./seed.ts";

async function leftOf(left: Locator, right: Locator) {
  const [a, b] = await Promise.all([left.boundingBox(), right.boundingBox()]);
  expect(a!.x + a!.width).toBeLessThanOrEqual(b!.x);
}

for (const width of [1440, 900, 390]) {
  test(`workspace panes and tabs at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/#/p/demo/t/${questions}`);
    const list = page.getByRole("region", { name: "スレッド一覧", includeHidden: true });
    const main = page.getByRole("region", { name: "調整役との会話", includeHidden: true });
    const thread = page.getByRole("region", { name: "スレッドの会話", includeHidden: true });
    const tabs = page.getByRole("tablist", { name: "表示する欄" });
    await expect(thread.getByRole("heading", { name: "配色の相談" })).toBeVisible();

    if (width === 1440) {
      await expect(tabs).toBeHidden();
      await expect(list).toBeVisible();
      await expect(main).toBeVisible();
      await leftOf(list, main);
      await leftOf(main, thread);
      return;
    }

    const coordTab = tabs.getByRole("tab", { name: /調整役/ });
    const listTab = tabs.getByRole("tab", { name: /スレッド一覧/ });
    const threadTab = tabs.getByRole("tab", { name: /配色の相談/ });
    await expect(tabs).toBeVisible();
    await expect(list).toBeHidden();
    if (width === 900) {
      await expect(coordTab).toBeHidden();
      await expect(main).toBeVisible();
      await leftOf(main, thread);
    } else {
      await expect(main).toBeHidden();
      await coordTab.click();
      await expect(main.getByRole("textbox")).toBeVisible();
      await expect(thread).toBeHidden();
      await expect(list).toBeHidden();
    }
    await listTab.click();
    await expect(list.getByRole("link", { name: /配色の相談/ })).toBeVisible();
    await expect(thread).toBeHidden();
    if (width === 900) await leftOf(main, list);
    else await expect(main).toBeHidden();

    await threadTab.click();
    await expect(thread.getByRole("textbox")).toBeVisible();
    await expect(list).toBeHidden();
    if (width === 390) await expect(main).toBeHidden();
  });
}

for (const width of [1440, 900]) {
  test(`coordinator replies stay inside the pane at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/#/p/demo/t/${questions}`);
    const main = page.getByRole("region", { name: "調整役との会話", includeHidden: true });
    const bubble = main.locator(".msg-bubble").filter({ hasText: "長い出力の例" });
    await expect(bubble).toBeVisible();
    const [pane, box] = await Promise.all([main.boundingBox(), bubble.boundingBox()]);
    expect(box!.x + box!.width).toBeLessThanOrEqual(pane!.x + pane!.width);
    const pre = bubble.locator("pre");
    expect(await pre.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  });
}
