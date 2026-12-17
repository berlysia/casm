import { expect, type Browser } from "@playwright/test";
import {
  base,
  event,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

async function capture(browser: Browser, width: number): Promise<Buffer> {
  const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
  try {
    const coord = thread("coord", "調整役", "idle");
    const worker = thread("t-2f301d07", "検索条件が戻る問題を調べる", "review_ready");
    const first = "前回の更新で修正済みです。";
    const report = {
      finding: first + "追加の変更は不要です。",
      evidence: "一覧に戻るテストで検索語が残ることを確認しました。",
      unchecked: "端末を切り替えた場合は未確認です。",
      next: "再発時は操作手順を記録します。",
    };
    worker.unchanged = { automatic: false, report, first };
    const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
    await serveWorkspace(page, {
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/diagnostics"]: null,
      [base + "/files"]: { files: [] },
      [base + "/memory"]: { topics: [] },
      [base + "/decisions/summary"]: {
        counts: { total: 0, ask: 0, stop: 0, delivery: 0 },
        cursor: 0,
      },
      [base + "/inbox"]: {
        threads: [coord, worker],
        hub: service,
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/threads/coord"]: response(coord, []),
      [base + "/threads/" + worker.thread]: response(worker, [
        event(1, "message", {
          thread: worker.thread,
          origin: "human",
          text: "詳細から一覧に戻ったときの検索条件を確認してください。",
        }),
        event(2, "state", { thread: worker.thread, state: "review_ready", ...report }),
      ]),
    });
    await page.goto(workspace + "/t/" + worker.thread);
    const result = page.getByRole("region", { name: "結果報告" });
    await expect(result.getByText("変更なしで完了")).toBeVisible();
    await expect(result.getByText("調整役の確認待ち")).toBeVisible();
    for (const line of Object.values(report)) await expect(result.getByText(line)).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    const detail = await page.screenshot();
    if (width === 390) await page.getByRole("tab", { name: /スレッド一覧/ }).click();
    const list = page.locator(".pane-list");
    await expect(list.getByText(first, { exact: true })).toBeVisible();
    await expect(list.getByText("調整役の確認待ち", { exact: false })).toBeVisible();
    if (width === 1440) return await page.screenshot();
    const rows = await page.screenshot();
    return await join(browser, width, [detail, rows]);
  } finally {
    await page.close();
  }
}

async function join(browser: Browser, width: number, pictures: Buffer[]) {
  const page = await browser.newPage({ viewport: { width, height: 844 } });
  try {
    await page.setContent(
      "<style>body{margin:0}img{display:block}</style>" +
        pictures
          .map((p) => '<img src="data:image/png;base64,' + p.toString("base64") + '">')
          .join(""),
    );
    await page
      .locator("img")
      .evaluateAll((images) =>
        Promise.all(images.map((img) => (img as HTMLImageElement).decode())),
      );
    return await page.screenshot({ fullPage: true });
  } finally {
    await page.close();
  }
}

let shots: Record<string, Buffer> | undefined;
export async function extraShots(browser: Browser): Promise<Record<string, Buffer>> {
  return (shots ??= {
    "unchanged-1440.png": await capture(browser, 1440),
    "unchanged-390.png": await capture(browser, 390),
  });
}
export async function sceneSheet(browser: Browser) {
  const pictures = await extraShots(browser);
  return join(browser, 1440, Object.values(pictures));
}
