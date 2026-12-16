// The coordinator's conversation when a check failed for a reason unrelated to the branch and
// the coordinator asked the hub to check the same commit once more: the first failure, the
// request with its reason, and the retried result all stay in view. The retried result counts
// the tests the first run failed and names the one that also failed elsewhere (flaky).
// Fixture data only; whoever runs it owns the browser and decides where the PNG goes.
import { expect, type Browser, type Page } from "@playwright/test";
import {
  base,
  event,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

const id = "t-7c31d0a2";
const title = "一覧の絞り込みを保存する";
const commit = "418c2660".padEnd(40, "0");
const reason = "時間切れで、落ちたテストは変更と無関係";
// The first run failed two tests; one of them also failed in another thread's check.
const slow = { file: "test/web-ui/list-filter.spec.ts", name: "絞り込みを保存して戻る" };
const other = { file: "test/project-store.test.ts", name: "保存の競合を待つ" };
export const widths = [1440, 390] as const;

export async function showRetriedCheck(page: Page) {
  const coord = thread("coord", "調整役", "idle");
  const worker = thread(id, title, "review_ready");
  const service = { running: true, generation: "a", updateAvailable: false };
  const events = [
    event(1, "message", { origin: "human", text: "絞り込みを保存できるようにしてください。" }),
    event(2, "verify.started", { origin: "hub", about: id, commit }),
    event(3, "verify.finished", {
      origin: "hub",
      about: id,
      started: 2,
      ok: false,
      exitCode: null,
      reason: "timed out after 1800s",
    }),
    event(4, "verify.retry", {
      origin: "agent",
      thread: "coord",
      about: id,
      commit,
      failed: 3,
      reason,
    }),
    event(5, "verify.started", { origin: "hub", about: id, commit, retry: 4 }),
    event(6, "verify.finished", {
      origin: "hub",
      about: id,
      started: 5,
      retry: 4,
      ok: true,
      exitCode: 0,
      retriedTests: [slow, other],
      flakyTests: [{ ...slow, checks: [1], threads: ["t-2b90e1f4"] }],
    }),
  ];
  await serveWorkspace(page, {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/decisions/summary"]: { counts: { total: 0, ask: 0, stop: 0, delivery: 0 } },
    [base + "/inbox"]: {
      threads: [coord, worker],
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/threads/coord"]: response(coord, events),
    [base + "/threads/" + id]: response(worker, []),
  });
  await page.goto(workspace);
  const pane = page.locator(".pane-main");
  for (const text of [
    title + " の確認 失敗: timed out after 1800s",
    `前回失敗した ${title} の確認を、調整役が同じコミット（418c2660）でやり直します: ${reason}`,
    `${title} の確認（やり直し） 通過 — 最初に落ちたテスト 2 件。揺れているテスト: ${slow.file} › ${slow.name}`,
  ])
    await expect(pane.getByText(text, { exact: true })).toBeVisible();
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const figures: string[] = [];
  for (const width of widths) {
    const page = await browser.newPage({
      viewport: { width, height: 844 },
      locale: "ja-JP",
      colorScheme: "light",
    });
    try {
      await showRetriedCheck(page);
      const png = await page.screenshot({ animations: "disabled" });
      figures.push(
        `<figure><figcaption>調整役の会話　${width}px　枝と関係ない失敗と、同じコミットの検査のやり直し（落ちたテストと揺れ）</figcaption><img src="data:image/png;base64,${png.toString("base64")}"></figure>`,
      );
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1878, height: 900 } });
  try {
    await sheet.setContent(`<!doctype html><style>
      body {display:grid;grid-template-columns:1440px 390px;gap:16px;margin:16px;background:#555}
      figure {margin:0} figcaption {color:white;font:600 14px sans-serif;margin-bottom:4px} img {display:block}
    </style>${figures.join("")}`);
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
