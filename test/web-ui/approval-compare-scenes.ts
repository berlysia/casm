// A conflict resolved after the approval: the question on the card, and the check's pictures of
// both commits beside it with the differing places marked. For verify-shot.ts and
// approval-compare.spec.ts. The pictures are of small fixture pages.
import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import type { Decision, Resolution, ResolutionShots } from "../../src/project/types.ts";
import {
  base,
  origin,
  project,
  response,
  serveWorkspace,
  staticHash,
  thread,
} from "./shot-fixture.ts";

const secure = origin.replace("http:", "https:");
export const worker = "t-4a5b6c7d";
export const from = "6a08fe85".padEnd(40, "0");
export const head = "934ea7f9".padEnd(40, "0");
const path = (name: string) => `${worker}/verify-${name}.png`;
const before = (name: string) => ({ path: path(name), at: "2026-12-16T09:10:00+09:00" });
const after = (name: string) => ({ path: path(name), at: "2026-12-16T15:40:00+09:00" });

export const shots: ResolutionShots[] = [
  { before: before("210"), after: after("240") },
  { scene: "list-390", after: after("240-list-390") },
  {
    scene: "settings-390",
    before: before("210-settings-390"),
    after: after("240-settings-390"),
    same: true,
  },
  // Tall, and different only at the very bottom.
  { scene: "long-page", before: before("210-long-page"), after: after("240-long-page") },
];
export function decision(pairs: ResolutionShots[], recorded: Partial<Resolution> = {}): Decision {
  return {
    kind: "delivery",
    id: "delivery:" + worker,
    thread: worker,
    title: "本人の作業待ちを一覧に出す",
    stage: "review",
    reason: "承認後の変更",
    shots: pairs,
    resolution: {
      reason: "unknown",
      title: "衝突の両側を残しました。画面の確認が残っています",
      before: "作業待ちの案件を一覧に出し、押すと手順を開きます。",
      after: "承認時と同じ表示です。別の変更で検査の場面が1つ増えました。",
      unchanged: "送信する内容と送信先は同じです。",
      opinion: "コードでは両方の変更が残っています。画像の比較は本人に確認してほしい点です。",
      focus: "解消後のホスト画像でも承認時と同じ一覧・展開表示を維持していますか？",
      from,
      head,
      diff: "+ 場面を1つ追加",
      ...recorded,
    },
  };
}

// The sheet's heading counts the scenes, so it changes though the screen under it does not.
const sheet = (count: number, label: string) => `<!doctype html><style>
  body { margin: 0; font: 28px sans-serif; background: #555; color: #fff; }
  h1, h2 { margin: 0; padding: 20px 32px; font-size: 28px; }
  main { margin: 0 32px 32px; padding: 32px; background: #f8fafc; color: #0f172a; display: grid; gap: 24px; }
  div { padding: 24px; border-radius: 12px; background: #fff; border: 2px solid #cbd5e1; }
  b { color: #b45309; }
</style><h1>変えた場面 1 / 全 ${count} 場面</h1><h2>human-work-scenes.ts</h2>
<main><div><b>あなたの作業待ち</b>　鍵を登録する</div><div>手順　設定画面を開きます</div>
<div>作業結果　登録した鍵の名前</div><div style="width: 12em">${label}</div></main>`;

const longPage = (last: string) => `<!doctype html><style>
  body { margin: 0; height: 5000px; position: relative; font: 40px sans-serif;
    background: repeating-linear-gradient(#fff 0 190px, #cbd5e1 190px 200px); }
  p { position: absolute; bottom: 0; margin: 0; padding: 0 32px; line-height: 60px; }
</style><p>${last}</p>`;

export async function pictures(browser: Browser): Promise<Map<string, Buffer>> {
  const page = await browser.newPage();
  try {
    // Each picture names its own size: the two of a pair must be equally wide to be compared.
    const take = async (width: number, height: number, html: string) => {
      await page.setViewportSize({ width, height });
      await page.setContent(html);
      const png = await page.screenshot({ animations: "disabled" });
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([width, height]);
      return png;
    };
    const small = await take(1280, 900, sheet(1, "この場面だけの画像"));
    return new Map([
      [path("210"), await take(1280, 900, sheet(38, "結果を担当に送る"))],
      [path("240"), await take(1280, 900, sheet(39, "結果を担当に送る"))],
      [path("210-long-page"), await take(1000, 5000, longPage("最後の行　保存する"))],
      [path("240-long-page"), await take(1000, 5000, longPage("最後の行　送信する"))],
      [path("240-list-390"), small],
      [path("210-settings-390"), small],
      [path("240-settings-390"), small],
    ]);
  } finally {
    await page.close();
  }
}

export async function openCompare(
  page: Page,
  shelf: Map<string, Buffer>,
  pairs: ResolutionShots[] = shots,
  recorded?: Partial<Resolution>,
) {
  const item = decision(pairs, recorded);
  const coord = thread("coord", "調整役", "idle");
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { ask: 0, delivery: 1, stop: 0, total: 1, rechecking: 0 };
  await serveWorkspace(
    page,
    {
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/inbox"]: {
        threads: [coord, thread(worker, item.title, "review_ready")],
        hub: service,
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/threads/coord"]: response(coord, []),
      [base + "/diagnostics"]: null,
      [base + "/files"]: { files: [] },
      [base + "/memory"]: { topics: [] },
      [base + "/decisions"]: { items: [item], counts, cursor: 1 },
      [base + "/decisions/summary"]: { counts, cursor: 1 },
    },
    secure,
  );
  await page.route("**" + base + "/shelf/**", (route) => {
    const name = decodeURIComponent(new URL(route.request().url()).pathname).slice(
      (base + "/shelf/").length,
    );
    const body = shelf.get(name);
    return body
      ? route.fulfill({ contentType: "image/png", body })
      : route.fulfill({ status: 404, body: "" });
  });
  await page.goto(secure + "/#/p/" + project + "/decisions");
  const panel = page.getByRole("region", { name: "確かめ方" });
  await expect(panel).toBeVisible();
  return panel;
}

export const decoded = (panel: Locator) =>
  panel
    .locator("img")
    .evaluateAll((all) => Promise.all(all.map((image) => (image as HTMLImageElement).decode())));

// The card and the enlarged view, each at both widths, by file name.
export async function comparePictures(browser: Browser): Promise<Record<string, Buffer>> {
  const shelf = await pictures(browser);
  const out: Record<string, Buffer> = {};
  for (const width of [1440, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      colorScheme: "light",
      locale: "ja-JP",
      timezoneId: "Asia/Tokyo",
    });
    try {
      const panel = await openCompare(page, shelf);
      for (const status of await panel.getByRole("status").all())
        await expect(status).toContainText("違いは印の 1 か所です");
      await decoded(panel);
      out[`approval-compare-${width}`] = await page.screenshot({
        animations: "disabled",
        fullPage: true,
      });
      await panel.getByRole("button", { name: "検査の全体画像（今）を拡大" }).click();
      const slide = page.getByRole("dialog").locator(".slide-image img");
      await slide.evaluate((el) => (el as HTMLImageElement).decode());
      await expect(page.locator(".slide-picture .difference-marks rect")).toHaveCount(1);
      out[`approval-compare-zoom-${width}`] = await page.screenshot({ animations: "disabled" });
    } finally {
      await page.close();
    }
  }
  return out;
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const all = await comparePictures(browser);
  const page = await browser.newPage({ viewport: { width: 1440 + 390 + 48, height: 900 } });
  try {
    await page.setContent(
      `<!doctype html><style>
        body { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 16px; margin: 16px; background: #555; }
        img { display: block; }
      </style>` +
        Object.values(all)
          .map((png) => `<img src="data:image/png;base64,${png.toString("base64")}">`)
          .join(""),
    );
    // In width pairs: the card at both widths, then the enlarged view.
    await page.addStyleTag({
      content:
        "img:nth-of-type(1) { order: 1 } img:nth-of-type(3) { order: 2 } img:nth-of-type(2) { order: 3 } img:nth-of-type(4) { order: 4 }",
    });
    await page
      .locator("img")
      .evaluateAll((images) =>
        Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
      );
    return await page.screenshot({ fullPage: true });
  } finally {
    await page.close();
  }
}
