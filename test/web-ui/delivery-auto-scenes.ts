// Pictures of the delivery in the coordinator's conversation for verify-shot.ts. A delivery the
// hub takes in by itself is one line without buttons; one that needs a person is one line with
// its approval button, and its reason and review open below on 詳細.
import { expect, type Browser } from "@playwright/test";
import type { DeliveryStatus } from "../../src/project/types.ts";
import { base, response, serveWorkspace, staticHash, thread, workspace } from "./shot-fixture.ts";

const review = {
  head: "44beff84884717fdd7536863b78d69960e90cc07",
  at: "2026-12-08T10:42:00+09:00",
  checks: "報告とテストを確認",
};
const automatic: DeliveryStatus = {
  stage: "checks",
  owner: "hub",
  label: "未納品（チェック待ち）",
  next: "チェック待ち",
  reason: null,
  review,
  automation: { state: "running" },
};
const manual: DeliveryStatus = {
  stage: "review",
  owner: "人",
  label: "未納品（承認待ち）",
  next: "納品案を確認する",
  reason: null,
  review,
  automation: { state: "excluded", reason: "納品前確認を指定中: 画面を本人が確認" },
};

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = thread("coord", "調整役", "idle");
  const auto = {
    ...thread("t-2b50e680", "変更のないスレッドを、人の承認なしで閉じられるようにする", "review_ready"),
    branch: "casm/2b50e680",
    delivery: automatic,
  };
  const held = {
    ...thread("t-0be1d0c3", "設定画面の配色を変更", "review_ready"),
    branch: "casm/0be1d0c3",
    delivery: manual,
  };
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 1, ask: 0, stop: 0, delivery: 1 };
  const pictures: string[] = [];
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
    try {
      await serveWorkspace(page, {
        "/api/system": { staticHash, web: service, hub: service },
        "/api/models": { agents: [] },
        [base + "/diagnostics"]: null,
        [base + "/files"]: { files: [] },
        [base + "/memory"]: { topics: [] },
        [base + "/decisions/summary"]: { counts, cursor: 0 },
        [base + "/inbox"]: {
          threads: [coord, auto, held],
          hub: service,
          replies: [],
          coordinator: { agent: "codex", model: null, effort: null },
        },
        [base + "/threads/coord"]: response(coord, []),
        [base + "/threads/" + auto.thread]: response(auto, []),
        [base + "/threads/" + held.thread]: response(held, []),
      });
      await page.goto(workspace);
      const main = page.locator(".pane-main");
      const slim = main.locator(`[data-card="delivery:${auto.thread}"]`);
      const card = main.locator(`[data-card="delivery:${held.thread}"]`);
      await expect(slim).toContainText("自動統合中");
      await expect(slim.getByRole("button", { name: /統合中…|納品案/ })).toHaveCount(0);
      await expect(card.getByRole("button", { name: "納品案を確認", exact: true })).toBeVisible();
      const height = (await slim.boundingBox())!.height;
      if (height > 48) throw new Error(`自動で取り込む納品の行が ${height}px あります`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      // A delivery that needs a person is one line with its approval until it is opened.
      const cardHeight = (await card.boundingBox())!.height;
      if (width >= 760 && cardHeight > 56)
        throw new Error(`承認が要る納品の行が ${cardHeight}px あります`);
      await expect(card.locator(".delivery-row-body")).toBeHidden();
      pictures.push((await page.screenshot()).toString("base64"));
      await card.getByRole("button", { name: "詳細" }).click();
      await expect(card.getByText(/納品前確認を指定中/).first()).toBeVisible();
      await expect(card.getByRole("button", { name: "納品案を確認", exact: true })).toBeVisible();
      pictures.push((await page.screenshot()).toString("base64"));
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1600, height: 844 } });
  try {
    await sheet.setContent(
      "<style>body{display:flex;flex-wrap:wrap;align-items:flex-start;gap:16px;margin:0;background:#555}</style>" +
        pictures.map((png) => '<img src="data:image/png;base64,' + png + '">').join(""),
    );
    await sheet
      .locator("img")
      .evaluateAll((images) =>
        Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
      );
    return await sheet.screenshot({ fullPage: true });
  } finally {
    await sheet.close();
  }
}
