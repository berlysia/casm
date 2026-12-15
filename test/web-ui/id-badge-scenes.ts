// One picture for verify-shot.ts, at desktop and phone widths: a reply that names cards and
// threads by id, each with where it stands now beside it (an open card, an answered one with the
// chosen option, and threads working, waiting for review and done). The phone drops the chosen
// option's name and keeps the state.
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
      card(40, "承認なしで閉じる対象をどこまでにしますか"),
    ],
  };
  const working = thread("t-0be1d0c3", "変更のないスレッドを閉じる判定", "working");
  const review = thread("t-1a2b3c4d", "催促の行を足す", "review_ready");
  const done = thread("t-5e6f7a8b", "投稿の番号とリンク", "done");
  const events = [
    event(41, "reply", {
      text:
        "カード c-30 の答えで報告をまとめました。カード c-40 はまだ伺っています。\n\n" +
        `- ${working.thread} は判定を直しています。\n` +
        `- ${review.thread} は確認をお願いします。\n` +
        `- ${done.thread} は取り込みました。`,
    }),
  ];
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 1, ask: 1, stop: 0, delivery: 0 };
  const pictures: string[] = [];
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
          threads: [coord, working, review, done],
          hub: service,
          replies: [],
          coordinator: { agent: "claude", model: null, effort: null },
        },
        [base + "/threads/coord"]: response(coord, events),
      });
      await page.goto(workspace);
      const post = page.locator('.pane-main [data-seq="41"]');
      await expect(post).toBeVisible();
      const badges = post.locator(".id-badge");
      // The phone hides the chosen option's name, so read the text as shown.
      const shown = [width > 480 ? "回答済み 2 全種類" : "回答済み 2", "未回答", "作業中", "確認待ち", "完了"];
      await expect(badges).toHaveText(shown, { useInnerText: true });
      await expect(badges.nth(1)).toHaveClass(/\bis-open\b/);
      await expect(badges.nth(3)).toHaveClass(/\bis-open\b/);
      await expect(badges.nth(4)).toHaveClass(/\bis-settled\b/);
      await post.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      expect(errors).toEqual([]);
      pictures.push((await page.screenshot()).toString("base64"));
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1846, height: 860 } });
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
