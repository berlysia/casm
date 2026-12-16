// Approvals the hub holds back until their checks are done: the decision list counts them in
// one line and says why only for the one that has sat still for a while. Fixture data only, for
// verify-shot.ts and decision-preparing.spec.ts.
import { expect, type Browser, type Page } from "@playwright/test";
import type { Decision, DecisionsResponse } from "../../src/project/types.ts";
import { base, origin, project, response, serveWorkspace, staticHash, thread } from "./shot-fixture.ts";

const secure = origin.replace("http:", "https:");
const ready: Decision = {
  kind: "delivery",
  id: "delivery:t-4e1a90c2",
  thread: "t-4e1a90c2",
  title: "会話のログで引き継ぎの文を畳む",
  stage: "review",
  reason: "納品前確認: 画面を本人が確認",
};
export const stalled = {
  thread: "t-bbf0cbab",
  title: "届いていない依頼の理由を示す",
  reason: "独立した点検の結果待ち（t-81c0f3aa）",
  since: "2026-12-16T09:00:00+09:00",
  stalled: true,
};
export const decisions: DecisionsResponse = {
  items: [ready],
  counts: { ask: 0, delivery: 1, stop: 0, total: 1, rechecking: 0, preparing: 3 },
  preparing: [
    {
      thread: "t-230d5486",
      title: "ホスト検査の順番を守る",
      reason: "ホスト検査を実行中です",
      since: "2026-12-16T10:20:00+09:00",
      stalled: false,
    },
    {
      thread: "t-c3fd69f1",
      title: "揺れたテストをやり直しで判定する",
      reason: "ホスト検査の順番待ちです",
      since: "2026-12-16T10:25:00+09:00",
      stalled: false,
    },
    stalled,
  ],
  cursor: 1,
};

export async function openPreparing(page: Page, data: DecisionsResponse = decisions) {
  const coord = thread("coord", "調整役", "idle");
  const views = [ready, ...(data.preparing ?? [])].map((entry) =>
    thread(entry.thread!, entry.title, "review_ready"),
  );
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  await serveWorkspace(
    page,
    {
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/inbox"]: {
        threads: [coord, ...views],
        hub: service,
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/threads/coord"]: response(coord, []),
      [base + "/diagnostics"]: null,
      [base + "/files"]: { files: [] },
      [base + "/memory"]: { topics: [] },
      [base + "/decisions"]: data,
      [base + "/decisions/summary"]: { counts: data.counts, cursor: 1 },
    },
    secure,
  );
  await page.goto(secure + "/#/p/" + project + "/decisions");
  const region = page.getByRole("region", { name: "casm が準備中の承認" });
  await expect(region).toBeVisible();
  return region;
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const figures: string[] = [];
  for (const width of [1440, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: 844 },
      colorScheme: "light",
      locale: "ja-JP",
      timezoneId: "Asia/Tokyo",
    });
    try {
      await openPreparing(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const shot = await page.screenshot({ animations: "disabled" });
      figures.push(
        `<figure><figcaption>${width}px　準備中の承認と、長く止まった理由</figcaption>` +
          `<img src="data:image/png;base64,${shot.toString("base64")}"></figure>`,
      );
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1440 + 390 + 48, height: 900 } });
  try {
    await sheet.setContent(
      `<!doctype html><style>
        body { display: flex; align-items: flex-start; gap: 16px; margin: 16px; background: #555; }
        figure { margin: 0; }
        figcaption { margin-bottom: 4px; color: #fff; font: 600 14px sans-serif; }
        img { display: block; }
      </style>${figures.join("")}`,
    );
    await sheet
      .locator("img")
      .evaluateAll((all) => Promise.all(all.map((image) => (image as HTMLImageElement).decode())));
    return await sheet.screenshot({ fullPage: true });
  } finally {
    await sheet.close();
  }
}
