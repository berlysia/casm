// The coordinator's conversation when retries passed: each result names the tests its first run
// failed on the same commit (flaky), with how many times that has happened so far. The rows
// wrap inside the frame with room around the text, keep the thread's name and stay apart from
// the time.
// Fixture data only; whoever runs it owns the browser and decides where the PNG goes.
import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import {
  base,
  event,
  openStatusRuns,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

const id = "t-7c31d0a2";
const title = "一覧の絞り込みを保存する";
const otherId = "t-2b90e1f4";
const otherTitle = "通知の画面の並びを直す";
const commit = "418c2660".padEnd(40, "0");
const slow = { file: "test/web-ui/list-filter.spec.ts", name: "絞り込みを保存して戻る" };
const store = { file: "test/project-store.test.ts", name: "保存の競合を待つ" };
const other0 = "b".repeat(40);
export const widths = [1440, 390] as const;

const first = `${otherTitle} の検査（やり直し） 通過 — 揺れているテスト: ${slow.file} › ${slow.name}（これまで 1 回）`;
const second = `${title} の検査（やり直し） 通過 — 揺れているテスト: ${slow.file} › ${slow.name}（これまで 2 回）、${store.file} › ${store.name}（これまで 1 回）`;

// The whole text inside the frame, with no sideways overflow, and the text clear of the time.
async function fits(row: Locator) {
  const body = row.locator(".sys-body");
  const words = body.locator(".sys-text");
  const time = body.locator("time");
  await expect(words).toBeInViewport({ ratio: 0.98 });
  expect(await body.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const [a, b] = [(await words.boundingBox())!, (await time.boundingBox())!];
  const apart =
    a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
  expect(apart).toBe(true);
  // Room between the text and the frame, and corners of a line, not an oval around the lines,
  // so no line runs into the curve.
  const frame = (await body.boundingBox())!;
  expect(a.x - frame.x).toBeGreaterThanOrEqual(8);
  expect(frame.x + frame.width - (a.x + a.width)).toBeGreaterThanOrEqual(8);
  expect(a.y - frame.y).toBeGreaterThanOrEqual(2);
  expect(frame.y + frame.height - (a.y + a.height)).toBeGreaterThanOrEqual(2);
  const radius = await body.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
  expect(radius).toBeLessThanOrEqual(a.x - frame.x + 1);
}

export async function showFailedTests(page: Page) {
  const coord = thread("coord", "調整役", "idle");
  const worker = thread(id, title, "review_ready");
  const other = thread(otherId, otherTitle, "review_ready");
  const service = { running: true, generation: "a", updateAvailable: false };
  const events = [
    event(1, "message", { origin: "human", text: "絞り込みを保存できるようにしてください。" }),
    // Another thread's check failed the test and passed on a retry of the same commit.
    event(2, "verify.started", { origin: "hub", about: otherId, commit: other0 }),
    event(3, "verify.finished", {
      origin: "hub",
      about: otherId,
      started: 2,
      ok: false,
      exitCode: 1,
      failedTests: [slow],
    }),
    event(4, "verify.retry", {
      origin: "agent",
      thread: "coord",
      about: otherId,
      commit: other0,
      failed: 3,
      reason: "時間切れで、変更と無関係",
    }),
    event(5, "verify.started", { origin: "hub", about: otherId, commit: other0, retry: 4 }),
    event(6, "verify.finished", {
      origin: "hub",
      about: otherId,
      started: 5,
      retry: 4,
      ok: true,
      exitCode: 0,
      retriedTests: [slow],
      flakyTests: [{ ...slow, count: 1, checks: [3] }],
    }),
    // This thread's check failed it too and passed on a retry: the second time so far.
    event(7, "verify.started", { origin: "hub", about: id, commit: commit }),
    event(8, "verify.finished", {
      origin: "hub",
      about: id,
      started: 7,
      ok: false,
      exitCode: 1,
      failedTests: [slow, store],
    }),
    event(9, "verify.retry", {
      origin: "agent",
      thread: "coord",
      about: id,
      commit: commit,
      failed: 8,
      reason:
        "落ちたテストは一覧の絞り込みと関係のない通知の画面のテストで、前にも同じ落ち方をした",
    }),
    event(10, "verify.started", { origin: "hub", about: id, commit: commit, retry: 9 }),
    event(11, "verify.finished", {
      origin: "hub",
      about: id,
      started: 10,
      retry: 9,
      ok: true,
      exitCode: 0,
      retriedTests: [slow, store],
      flakyTests: [
        { ...slow, count: 2, checks: [3, 8] },
        { ...store, count: 1, checks: [8] },
      ],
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
      threads: [coord, worker, other],
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/threads/coord"]: response(coord, events),
    [base + "/threads/" + id]: response(worker, []),
    [base + "/threads/" + otherId]: response(other, []),
  });
  await page.goto(workspace);
  const pane = page.locator(".pane-main");
  await openStatusRuns(pane);
  for (const text of [first, second])
    await expect(pane.getByText(text, { exact: true })).toBeVisible();
  for (const text of [first, second]) {
    const row = pane.locator(".sys-divider").filter({ hasText: text });
    await expect(row).toHaveCount(1);
    await row.scrollIntoViewIfNeeded();
    await fits(row);
  }
  // The retry requests are plain rows too (one wraps at 390px): the same room and corners.
  const asks = pane.locator(".sys-divider").filter({ hasText: "やり直します" });
  await expect(asks).toHaveCount(2);
  for (const row of await asks.all()) {
    await row.scrollIntoViewIfNeeded();
    await fits(row);
  }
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
      await showFailedTests(page);
      const png = await page.screenshot({ animations: "disabled" });
      figures.push(
        `<figure><figcaption>調整役の会話　${width}px　落ちたテストと揺れているテストを添えた検査の結果</figcaption><img src="data:image/png;base64,${png.toString("base64")}"></figure>`,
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
