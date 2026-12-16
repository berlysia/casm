// Pictures for verify-shot.ts: neighbouring status lines in the coordinator's conversation fold
// to one line, so the replies between them stay in view. Opened, the runs list every line, which
// is also how the conversation looked before they folded. The last turn answered without a reply:
// its words keep one folded line.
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

export const widths = [1440, 390] as const;
export const replies = [
  "絞り込みの保存と通知の並びを、別々のスレッドに任せました。",
  "通知の並びは取り込みまで終わりました。絞り込みの保存は検査で 1 件落ちたため、直しを頼んでいます。",
] as const;
export const aside = "承知しました。文字の大きさは、取り込みの後で確かめます。";
const filter = { ...thread("t-7c31d0a2", "一覧の絞り込みを保存する", "working"), createdSeq: 3 };
const order = { ...thread("t-2b90e1f4", "通知の画面の並びを直す", "done"), createdSeq: 5 };
const words = { ...thread("t-5d18c6b7", "設定の画面の言葉をそろえる", "done"), createdSeq: 11 };

export async function openConversation(page: Page, path = "") {
  const coord = thread("coord", "調整役", "idle");
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const report = (seq: number, about: string, state: string) =>
    event(seq, "report", { origin: "hub", about, state });
  const check = (seq: number, about: string, ok: boolean) =>
    event(seq, "verify.finished", { origin: "hub", about, ok, exitCode: ok ? 0 : 1 });
  const events = [
    event(1, "message", {
      origin: "human",
      text: "絞り込みを保存できるようにして、通知の並びも直してください。",
    }),
    event(2, "thread.requested", { title: filter.title, agent: "codex" }),
    event(4, "thread.requested", { title: order.title, agent: "codex" }),
    event(6, "reply", { text: replies[0] }),
    check(7, order.thread, true),
    report(8, order.thread, "review_ready"),
    event(9, "thread.requested", { title: words.title, agent: "codex" }),
    event(10, "protocol.rejected", {
      feedback: true,
      action: "thread.send",
      target: order.thread,
      reason: "宛先のスレッドは終了しています",
    }),
    event(12, "message", { origin: "human", text: "いまの状況を教えてください。" }),
    report(13, order.thread, "done"),
    check(14, words.thread, true),
    report(15, words.thread, "review_ready"),
    check(16, filter.thread, false),
    event(17, "reply", { text: replies[1] }),
    report(18, words.thread, "done"),
    check(19, filter.thread, true),
    event(20, "message", { origin: "human", text: "通知の文字の大きさも見ておいてください。" }),
    event(21, "turn.finished", { origin: "hub", turn: 1 }),
  ];
  await serveWorkspace(page, {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/decisions/summary"]: { counts: { total: 0, ask: 0, stop: 0, delivery: 0 } },
    [base + "/inbox"]: {
      threads: [coord, filter, order, words],
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/threads/coord"]: { ...response(coord, events), asides: { 21: aside } },
  });
  await page.goto(workspace + path);
  const pane = page.locator(".pane-main");
  await expect(pane.locator(".status-run")).toHaveCount(4);
  return pane;
}

// Every line between the messages ends with its time at the same place, whatever the text before
// it and whether or not it has a number, and the text stops before both.
export async function stampsAlign(pane: Locator) {
  const lines = await pane
    .locator(".sys-body:has(.row-stamp), .status-run-toggle")
    .evaluateAll((rows) =>
      rows.map((row) => {
        const box = (selector: string) => row.querySelector(selector)!.getBoundingClientRect();
        const words = box(".sys-text, .status-run-counts, .thread-start-title");
        return {
          text: row.textContent!.slice(0, 40),
          words: words.right,
          stamp: box(".row-stamp").left,
          time: box("time").right,
          inside: row.scrollWidth <= row.clientWidth,
        };
      }),
    );
  expect(lines.length).toBeGreaterThan(3);
  for (const line of lines) {
    expect(Math.abs(line.time - lines[0]!.time), line.text).toBeLessThanOrEqual(1);
    expect(line.words, line.text).toBeLessThanOrEqual(line.stamp);
    expect(line.inside, line.text).toBe(true);
  }
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const figures: string[] = [];
  for (const open of [false, true])
    for (const width of widths) {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        locale: "ja-JP",
        timezoneId: "Asia/Tokyo",
        colorScheme: "dark",
      });
      try {
        const pane = await openConversation(page);
        if (open) await openStatusRuns(pane);
        else await expect(pane.getByText(replies[1])).toBeInViewport();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        await stampsAlign(pane);
        const png = await page.screenshot({ animations: "disabled" });
        const label = open
          ? "まとめた行をすべて開いたところ（まとめる前の並びに相当）"
          : "続く状態の行をまとめたところ（最初の表示）";
        figures.push(
          `<figure><figcaption>${width}px　${label}</figcaption><img src="data:image/png;base64,${png.toString("base64")}"></figure>`,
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
