// One picture for verify-shot.ts, at desktop and phone widths. Top: a reply whose post numbers are
// links, beside a pull request's number that is not. Bottom: the thread one of them opens, with
// the post lit up and the way back at the lower left, across from 最新へ.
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

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = thread("coord", "調整役", "idle");
  const worker = thread("t-0be1d0c3", "通知の文面を直す", "working");
  const coordinator = [
    event(18_120, "message", { origin: "human", text: "通知の文面はどこまで決まりましたか" }),
    event(18_190, "reply", {
      text:
        "文面の案は #18151 にあります。確かめた端末は #18163 の一覧のとおりです。\n\n" +
        "前の版は PR #1889 で取り込み済みです。",
    }),
  ];
  const posts = Array.from({ length: 24 }, (_, i) =>
    event(18_141 + i, "post", {
      thread: worker.thread,
      text:
        i === 10
          ? "文面の案です。\n\n- 質問が届いたとき「回答をお待ちしています」\n- 納品できるとき「確認をお願いします」"
          : `${i + 1} 件目の画面で、文面の長さと折り返しを確かめました。`,
    }),
  );
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 0, ask: 0, stop: 0, delivery: 0 };
  const pictures: string[][] = [[], []];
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
        [base + "/threads/coord"]: response(coord, coordinator),
        [base + "/threads/" + worker.thread]: response(worker, posts),
        [base + "/posts/18151"]: {
          seq: 18_151,
          kind: "post",
          threads: [worker.thread],
          detail: false,
        },
      });
      await page.goto(workspace);
      const links = page.locator('.pane-main [data-seq="18190"] .id-link');
      await expect(links).toHaveText(["#18151", "#18163"]);
      pictures[0]!.push((await page.screenshot()).toString("base64"));

      await links.first().click();
      const sub = page.locator(".pane-sub");
      const post = sub.locator('[data-seq="18151"]');
      await expect(post).toBeInViewport();
      await expect(sub.getByRole("button", { name: /元の位置へ戻る/ })).toBeInViewport();
      await expect(sub.getByRole("button", { name: "最新へ" })).toBeInViewport();
      // The light goes out after a moment; hold it for the picture.
      await post.evaluate((el) => el.classList.add("quote-highlight"));
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      expect(errors).toEqual([]);
      pictures[1]!.push((await page.screenshot()).toString("base64"));
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1846, height: 1704 } });
  try {
    await sheet.setContent(
      "<style>body{display:grid;grid-template-columns:auto auto;gap:16px;margin:0;" +
        "background:#555;justify-content:start}</style>" +
        pictures
          .flat()
          .map((data) => '<img src="data:image/png;base64,' + data + '">')
          .join(""),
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
