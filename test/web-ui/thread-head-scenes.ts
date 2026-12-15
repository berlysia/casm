// Pictures of the thread pane's head for verify-shot.ts. On a phone it follows the coordinator's:
// the tab names the thread, so the head keeps the state, the details and the way back on one line
// and the pane reaches the page edges. A wide screen keeps the title and the frame.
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

const title = "通知を減らす 3 案（t-eb50d167）の独立レビュー（取り込み後の確認）";

async function open(browser: Browser, width: number): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
  const coord = thread("coord", "調整役", "idle");
  const worker = thread("t-6a1f0c22", title, "done");
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 0, ask: 0, stop: 0, delivery: 0 };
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
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/threads/coord"]: response(coord, []),
    [base + "/threads/" + worker.thread]: response(worker, [
      event(1, "message", {
        origin: "human",
        thread: worker.thread,
        text: "取り込み済みの変更を独立にレビューしてください。",
      }),
      event(2, "reply", {
        thread: worker.thread,
        text: "前の報告のまま「取り込み済みのままでよい」。後でよい指摘は別スレッドで直す候補です。",
      }),
      event(3, "thread.closed", { thread: worker.thread, verdict: "discarded" }),
    ]),
  });
  await page.goto(workspace + "/t/" + worker.thread);
  return page;
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const pictures: string[] = [];
  for (const width of [1440, 390]) {
    const page = await open(browser, width);
    try {
      const pane = page.locator(".pane-sub");
      const head = pane.locator(".sub-head");
      await expect(pane.getByRole("heading", { name: title })).toBeAttached();
      await expect(head.getByRole("button", { name: "スレッドの選択を解除" })).toBeVisible();
      await expect(head.locator("summary", { hasText: "詳細" })).toBeVisible();
      const box = (await head.boundingBox())!;
      const paneBox = (await pane.boundingBox())!;
      if (width < 760) {
        if (box.height > 44) throw new Error(`狭い画面のスレッドの見出しが ${box.height}px あります`);
        if (paneBox.x !== 0 || paneBox.width !== width)
          throw new Error("狭い画面のスレッドの欄が画面の端まで届いていません");
      } else {
        await expect(pane.getByRole("heading", { name: title })).toBeVisible();
        await expect(pane).toHaveCSS("border-left-width", "1px");
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      pictures.push((await page.screenshot()).toString("base64"));
      if (width < 760) {
        // Opening the details brings the full title back above them.
        await head.locator("summary", { hasText: "詳細" }).click();
        await expect(pane.getByRole("heading", { name: title })).toBeVisible();
        pictures.push((await page.screenshot()).toString("base64"));
      }
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1600, height: 844 } });
  try {
    await sheet.setContent(
      "<style>body{display:flex;flex-wrap:wrap;align-items:flex-start;gap:16px;margin:0;background:#555}</style>" +
        pictures.map((png) => '<img src="data:image/png;base64,' + png + '">').join(""),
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
