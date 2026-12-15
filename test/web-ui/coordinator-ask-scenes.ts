// One picture of the coordinator's own questions for verify-shot.ts, at desktop and phone widths:
// an open card and an answered one, a later reply that points at the open card (c-40) and at a
// thread by id, both shown as links, and each post's number that copies its permanent address.
// The second row opens a permanent address (?seq=) and shows the post it lights up.
import { expect, type Browser } from "@playwright/test";
import type { Card } from "../../src/project/types.ts";
import {
  at,
  base,
  event,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

const workerId = "t-0be1d0c3";

function card(seq: number, question: string, answered: Card["answered"] = null): Card {
  return {
    card: `c-${seq}`,
    seq,
    thread: "coord",
    question,
    options: [
      { label: "レビューと調査だけ", consequence: "実装の失敗を承認待ちに残し、見落としません。" },
      { label: "全種類", consequence: "一覧が片づきやすくなります。" },
    ],
    recommended: 0,
    cardSha256: "hash-" + seq,
    origin: "agent",
    about: null,
    irreversible: false,
    proceeding: false,
    tainted: false,
    answered,
    withdrawn: null,
  };
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = {
    ...thread("coord", "調整役", "blocked"),
    cards: [
      card(30, "報告はどの粒度でまとめますか", { option: 2, label: "全種類", seq: 33, at }),
      card(40, "承認なしで閉じる対象をどこまでにしますか。基準は、実装の失敗を見落とさないことです。"),
    ],
  };
  const worker = thread(workerId, "変更のないスレッドを閉じる判定", "working");
  const events = [
    event(20, "message", { origin: "human", text: "通知を減らす案をまとめて" }),
    event(31, "reply", { text: "報告の粒度をカードで伺いました。" }),
    event(36, "reply", { text: `${workerId} で判定を直しています。` }),
    event(41, "reply", {
      text: `カード c-40 へのお返事をお待ちしています。作業は ${workerId} で続けています。`,
    }),
  ];
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 1, ask: 1, stop: 0, delivery: 0 };
  const pictures: string[] = [];
  for (const path of ["", "?seq=36"])
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
      try {
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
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
            coordinator: { agent: "claude", model: null, effort: null },
          },
          [base + "/threads/coord"]: response(coord, events),
          [base + "/threads/" + workerId]: response(worker, []),
        });
        await page.goto(workspace + path);
        const main = page.locator(".pane-main");
        // The permanent address lights its post for 1.6 s, so look before anything else.
        if (path) await expect(main.locator('[data-seq="36"]')).toHaveClass(/quote-highlight/);
        const open = main.locator('[data-card="c-40"]');
        await expect(open).toBeVisible();
        await expect(open.getByText("調整役からの質問")).toBeVisible();
        await expect(main.locator('[data-card="c-30"]')).toContainText("回答済み");
        // An accessible name folds the ideographic space after the id into a plain one.
        const link = main.getByRole("button", { name: /^c-40\s調整役の未回答の質問へ移動/ });
        await expect(link).toHaveClass(/\bis-open\b/);
        const threadLink = main.getByRole("button", {
          name: new RegExp(`^${workerId}\\sスレッド「`),
        });
        await expect(threadLink.first()).toBeVisible();
        const number = main.getByRole("button", { name: "投稿 #41 へのリンクをコピー" });
        await expect(number).toBeVisible();
        if (path) await expect(main.locator('[data-seq="36"]')).toBeInViewport();
        else await main.locator('[data-seq="41"]').scrollIntoViewIfNeeded();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        expect(errors).toEqual([]);
        pictures.push((await page.screenshot()).toString("base64"));
      } finally {
        await page.close();
      }
    }
  const sheet = await browser.newPage({ viewport: { width: 1846, height: 1704 } });
  try {
    await sheet.setContent(
      "<style>body{display:grid;grid-template-columns:auto auto;gap:16px;margin:0;" +
        "background:#555;justify-content:start}</style>" +
        pictures.map((data) => '<img src="data:image/png;base64,' + data + '">').join(""),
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
