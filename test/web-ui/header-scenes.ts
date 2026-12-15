// Pictures for verify-shot.ts: thread titles in the list wrap between phrases, and on a narrow
// screen the system menu opens below a header that a long project name takes to three lines.
import { expect, type Browser, type Page } from "@playwright/test";
import { origin, response, serveWorkspace, staticHash, thread } from "./shot-fixture.ts";

// 40 characters, the longest project name, so the narrow header needs its third line.
const project = "casm-dotfiles-skill-maintenance-ops-2026";
const base = "/api/p/" + project;
const workspace = origin + "/#/p/" + project;

async function open(browser: Browser, width: number, path: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
  const coord = thread("coord", "調整役", "idle");
  const threads = [
    coord,
    thread("t-411e14d2", "外部資料を参照したスレッドの画像をレビューの自動添付から外す", "done"),
    thread("t-a4603b0c", "納品前確認の欄で理由の入力欄と送信ボタンの間に余白を確保する", "working"),
    thread("t-0be1d0c3", "スレッド一覧の題名を文節の切れ目で折り返す", "review_ready"),
  ];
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
      threads,
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    ...Object.fromEntries(threads.map((t) => [base + "/threads/" + t.thread, response(t, [])])),
  });
  await page.goto(workspace + path);
  return page;
}

export async function scenePictures(browser: Browser): Promise<{ name: string; png: Buffer }[]> {
  const pictures: { name: string; png: Buffer }[] = [];
  for (const width of [1440, 390]) {
    const page = await open(browser, width, "");
    try {
      if (width < 760) await page.locator(".ws-tab-list").click();
      const title = page.locator(".thread-row-title").first();
      await expect(title).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      const list = page.locator(".pane-list");
      pictures.push({ name: `thread-title-${width}`, png: await list.screenshot() });
    } finally {
      await page.close();
    }
  }
  const overlaps: number[] = [];
  for (const width of [440, 390, 360]) {
    const page = await open(browser, width, "/t/t-0be1d0c3");
    try {
      const header = page.locator("header.topbar");
      await page.locator(".system-trigger").click();
      const menu = page.getByRole("dialog", { name: "システムと表示設定" });
      await expect(menu).toBeVisible();
      pictures.push({ name: `system-menu-${width}`, png: await page.screenshot() });
      const bottom = (await header.boundingBox())!;
      const top = (await menu.boundingBox())!;
      // Without anchor positioning the menu keeps a fixed offset below a one-line header.
      const anchored = await page.evaluate(() => CSS.supports("top: anchor(bottom)"));
      if (anchored && top.y < bottom.y + bottom.height) overlaps.push(width);
    } finally {
      await page.close();
    }
  }
  // Every picture is taken first, so a failure still shows what overlapped.
  if (overlaps.length)
    throw Object.assign(new Error(`システムメニューがヘッダーに重なる幅: ${overlaps.join("、")}px`), {
      pictures,
    });
  return pictures;
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const pictures = await scenePictures(browser);
  const sheet = await browser.newPage({ viewport: { width: 1600, height: 844 } });
  try {
    await sheet.setContent(
      "<style>body{display:flex;flex-wrap:wrap;align-items:flex-start;gap:16px;margin:0;background:#555}</style>" +
        pictures
          .map(({ png }) => '<img src="data:image/png;base64,' + png.toString("base64") + '">')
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
