// One picture for verify-shot.ts: a finished worktree the coordinator has yet to check sits
// quietly in the list beside one whose plan waits for the person, and its guide says nothing
// waits on the person while early approval stays reachable. Desktop and phone widths.
import { expect, type Browser } from "@playwright/test";
import { deliveryState } from "../../src/project/delivery-state.ts";
import type { SessionRecord } from "../../src/state.ts";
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

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = thread("coord", "調整役", "idle");
  const head = "f12a0d39" + "1".repeat(32);
  const record = { worktree: { head } } as SessionRecord;
  const unchecked = {
    ...thread("t-0c0a1d2e", "検索結果の配色を調整", "review_ready"),
    branch: "casm/0c0a1d2e",
    deliveryHold: { origin: "human" as const, seq: 2, at, reason: "画面を本人が確認" },
  };
  unchecked.delivery = deliveryState([], record, "review_ready");
  const checked = {
    ...thread("t-0c0a1d2f", "設定画面の文言を直す", "review_ready"),
    branch: "casm/0c0a1d2f",
    deliveryHold: { origin: "human" as const, seq: 3, at, reason: "文言を本人が確認" },
  };
  const reviewed = event(9, "thread.reviewed", {
    thread: checked.thread,
    from: "coord",
    head,
    checks: "報告・テスト通過・棚の画面を確認",
  });
  checked.delivery = deliveryState([reviewed], record, "review_ready");
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 1, ask: 0, stop: 0, delivery: 1 };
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
          threads: [coord, unchecked, checked],
          hub: service,
          replies: [],
          coordinator: { agent: "codex", model: null, effort: null },
        },
        [base + "/threads/coord"]: response(coord, []),
        [base + "/threads/" + unchecked.thread]: response(unchecked, []),
        [base + "/threads/" + checked.thread]: response(checked, [reviewed]),
      });
      await page.goto(workspace + "/t/" + unchecked.thread);
      const guide = page.locator(".pane-sub .guide-box[data-quiet]");
      await expect(guide).toContainText("操作は不要です");
      await expect(guide).toContainText("確認を待たずに承認する");
      if (width === 1440) {
        const row = (title: string) => page.locator(".thread-row", { hasText: title });
        await expect(row(unchecked.title!)).not.toHaveClass(/needs-you/);
        await expect(row(checked.title!)).toHaveClass(/needs-you/);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      expect(errors).toEqual([]);
      pictures.push((await page.screenshot()).toString("base64"));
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
