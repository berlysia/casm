import { expect, type Browser, type Page } from "@playwright/test";
import type { DecisionsResponse } from "../../src/project/types.ts";
import {
  base,
  origin,
  project,
  response,
  serveWorkspace,
  staticHash,
  thread,
} from "./shot-fixture.ts";

export async function openDiscard(page: Page) {
  const secure = origin.replace("http:", "https:");
  const coord = thread("coord", "調整役", "idle");
  const work = thread("t-0ab31c82", "検索結果の並び順を比較する", "review_ready");
  const data: DecisionsResponse = {
    items: [
      {
        kind: "discard",
        stage: "proposal",
        proposal: 12,
        id: "discard:12",
        thread: work.thread,
        title: work.title,
        reason: "比較が終わり、結果は棚に保存しました。検討用の変更は納品しません。",
        branch: "casm/ab29de31",
        head: "24ac0219fd44bb3b528f7448fbda94bf1e29be6f",
        remote: true,
      },
    ],
    counts: { total: 1, discard: 1, ask: 0, delivery: 0, stop: 0 },
    cursor: 12,
  };
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  await serveWorkspace(
    page,
    {
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/inbox"]: {
        threads: [coord, work],
        hub: service,
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/threads/coord"]: response(coord, []),
      [base + "/diagnostics"]: null,
      [base + "/files"]: { files: [] },
      [base + "/memory"]: { topics: [] },
      [base + "/decisions"]: data,
      [base + "/decisions/summary"]: { counts: data.counts, cursor: 12 },
    },
    secure,
  );
  await page.goto(secure + "/#/p/" + project + "/decisions");
  await expect(page.getByText("閉じる案", { exact: true })).toBeVisible();
  await expect(page.getByText(/棚のファイルは残ります/)).toBeVisible();
  await expect(page.getByRole("button", { name: "ブランチを捨てて閉じる" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "却下" })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    page.viewportSize()!.width,
  );
}

export async function sceneSheet(browser: Browser) {
  const images = [];
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, colorScheme: "light" });
    try {
      await openDiscard(page);
      const shot = await page.screenshot({ animations: "disabled", fullPage: true });
      images.push('<img src="data:image/png;base64,' + shot.toString("base64") + '">');
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1846, height: 844 } });
  try {
    await sheet.setContent(
      "<style>body{margin:0;display:flex;gap:16px;align-items:start;background:#555}</style>" +
        images.join(""),
    );
    await sheet
      .locator("img")
      .evaluateAll((all) => Promise.all(all.map((img) => (img as HTMLImageElement).decode())));
    return await sheet.screenshot({ fullPage: true });
  } finally {
    await sheet.close();
  }
}
