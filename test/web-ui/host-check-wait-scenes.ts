// Picture for verify-shot.ts at 1440px and 390px: a work-in-progress screenshot request that
// waits because another host check is running. The fixture alone draws it; no project is needed.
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
  const worker = thread("t-ccddeeff", "検査待ちの表示を確かめる", "blocked");
  const id = worker.thread;
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const events = [
    event(1, "preview.requested", { thread: id }),
    event(2, "preview.waiting", {
      thread: id,
      origin: "hub",
      request: 1,
      reason: "ほかの検査の終了待ち",
    }),
  ];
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
        [base + "/threads/" + id]: response(worker, events),
      });
      await page.goto(workspace + "/t/" + id);
      const pane = page.locator(".pane-sub");
      await expect(pane.getByText(/画面の撮影を依頼しました/).last()).toBeInViewport();
      await expect(
        pane.getByText(/ほかの検査が終わるまで、画面の検査の開始を待っています/).last(),
      ).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      pictures.push((await page.screenshot({ animations: "disabled" })).toString("base64"));
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1846, height: 844 } });
  try {
    await sheet.setContent(
      "<style>body{display:flex;gap:16px;margin:0;background:#555}</style>" +
        pictures.map((data) => '<img src="data:image/png;base64,' + data + '">').join(""),
    );
    await sheet
      .locator("img")
      .evaluateAll((images) =>
        Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
      );
    return await sheet.screenshot();
  } finally {
    await sheet.close();
  }
}
