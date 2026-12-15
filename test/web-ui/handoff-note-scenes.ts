// The coordinator's handoff note for verify-shot.ts: folded to one notice line by default, and
// opened from the keyboard to the whole text, on a desktop pane and on a phone.
import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import {
  base,
  event,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

const note = [
  "## 進めている判断",
  "- t-b723b629 の帳簿を引く手段は review_ready。納品案の確認待ち。",
  "- 未配達の入力の表示（t-bbf0cbab）は timeline.ts で重なるため、先に入った方へ追従を頼む。",
  "## 人との約束",
  "- 急ぎではない作業は、夜のうちに納品案まで進めておく。",
  "## 次に見るもの",
  "- 確認の結果と、狭い画面での撮影。",
].join("\n");

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = thread("coord", "調整役", "idle");
  const events = [
    event(6519, "message", { origin: "human", text: "今日の作業をまとめておいてください。" }),
    event(6520, "reply", { text: "まとめました。続きは次のセッションで進めます。" }),
    event(6521, "handoff", { text: note }),
    event(6522, "coordinator.renewed", { origin: "hub", reason: "compact" }),
  ];
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 0, ask: 0, stop: 0, delivery: 0 };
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
          threads: [coord],
          hub: service,
          replies: [],
          coordinator: { agent: "codex", model: null, effort: null },
        },
        [base + "/threads/coord"]: response(coord, events),
      });
      await page.goto(workspace);
      const row = page.locator('.pane-main [data-seq="6521"]');
      const details = row.locator("details.handoff-note");
      const summary = details.locator("summary");
      const body = details.locator(".handoff-text");
      await expect(summary).toContainText("調整役の引き継ぎの文");
      await expect(summary.getByRole("button", { name: /#6521/ })).toBeVisible();
      await expect(body).toBeHidden();
      await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
      // Folded, the note takes no more than a notice line, even on a phone.
      expect((await summary.boundingBox())!.height).toBeLessThan(40);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      pictures.push((await around(page, row)).toString("base64"));

      await summary.focus();
      await page.keyboard.press("Enter");
      await expect(details).toHaveJSProperty("open", true);
      await expect(body).toBeVisible();
      await expect(body).toContainText("先に入った方へ追従を頼む");
      await expect(body).toContainText("狭い画面での撮影");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      pictures.push((await around(page, row)).toString("base64"));

      // The post's number copies its address without folding the note again.
      await summary.getByRole("button", { name: /#6521/ }).click();
      await expect(details).toHaveJSProperty("open", true);
      await summary.focus();
      await page.keyboard.press("Space");
      await expect(details).toHaveJSProperty("open", false);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }
  // Folded on the first row, opened on the second; desktop on the left, phone on the right.
  const [wideFolded, wideOpen, narrowFolded, narrowOpen] = pictures;
  const sheet = await browser.newPage({ viewport: { width: 1846, height: 2 * CLIP + 16 } });
  try {
    await sheet.setContent(
      "<style>body{display:flex;flex-wrap:wrap;gap:16px;margin:0;background:#555;width:1846px}</style>" +
        [wideFolded, narrowFolded, wideOpen, narrowOpen]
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

// Only the band around the note, so the sheet stays small beside the other scenes.
const CLIP = 420;
async function around(page: Page, row: Locator): Promise<Buffer> {
  await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const box = (await row.boundingBox())!;
  const height = page.viewportSize()!.height;
  const y = Math.max(0, Math.min(box.y - 100, height - CLIP));
  return page.screenshot({ clip: { x: 0, y, width: page.viewportSize()!.width, height: CLIP } });
}
