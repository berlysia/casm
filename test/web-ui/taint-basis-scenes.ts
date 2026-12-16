// Pictures for verify-shot.ts: a delivery held because the thread read outside itself, opened on
// 詳細, so the reason shows what was read, what follows and what to check, one line each.
import { expect, type Browser } from "@playwright/test";
import { directTaintReason, ledgerBasis } from "../../src/project/taint-basis.ts";
import type { DeliveryStatus } from "../../src/project/types.ts";
import { base, response, serveWorkspace, staticHash, thread, workspace } from "./shot-fixture.ts";

const reason = directTaintReason([
  {
    turn: 3,
    at: "2026-12-16T09:05:40.000Z",
    basis: ledgerBasis({
      calls: [
        {
          at: "2026-12-16T09:05:33.000Z",
          tool: "Bash",
          calls: ["gh auth status", "gh run list …"],
          targets: ["GitHub（gh）"],
          outcome: "error",
        },
      ],
      more: 0,
    }),
  },
  { turn: 1, at: "2026-12-15T02:10:00.000Z", basis: null },
]);
const held: DeliveryStatus = {
  stage: "review",
  owner: "人",
  label: "未納品（承認待ち）",
  next: "納品案を確認する",
  reason: null,
  review: {
    head: "44beff84884717fdd7536863b78d69960e90cc07",
    at: "2026-12-16T18:42:00+09:00",
    checks: "報告とテストを確認",
  },
  automation: { state: "excluded", reason },
};

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = thread("coord", "調整役", "idle");
  const worker = {
    ...thread("t-55a106b3", "CI の失敗を調べて直す", "review_ready"),
    branch: "casm/55a106b3",
    delivery: held,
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
          threads: [coord, worker],
          hub: service,
          replies: [],
          coordinator: { agent: "codex", model: null, effort: null },
        },
        [base + "/threads/coord"]: response(coord, []),
        [base + "/threads/" + worker.thread]: response(worker, []),
      });
      await page.goto(workspace);
      const card = page.locator(".pane-main").locator(`[data-card="delivery:${worker.thread}"]`);
      await card.getByRole("button", { name: "詳細" }).click();
      await expect(card.getByText(/見たもの: .*gh auth status/).first()).toBeVisible();
      await expect(card.getByText(/確かめること/).first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      pictures.push((await page.screenshot({ fullPage: true })).toString("base64"));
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
