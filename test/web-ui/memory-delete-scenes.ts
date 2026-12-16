import { expect, type Browser } from "@playwright/test";
import { cardsOf } from "../../src/project/derive.ts";
import { base, event, response, serveWorkspace, staticHash, thread, workspace } from "./shot-fixture.ts";

async function shoot(browser: Browser, width: number): Promise<Buffer> {
  const events = [
    event(40, "memory.delete.requested", { topic: "migration", why: "移行が終わったため" }),
    event(41, "ask", {
      origin: "hub",
      about: 40,
      irreversible: true,
      recommended: null,
      tainted: true,
      question: "恒久記憶「migration」を削除しますか？（外部資料の参照あり）\n理由　移行が終わったため\n本文の冒頭　旧環境への接続手順",
      options: [
        { label: "削除する", consequence: "本文と索引の項目を削除し、削除前の内容をイベントログに残します。" },
        { label: "残す", consequence: "記憶をそのまま残します。" },
      ],
    }),
  ];
  const coord = { ...thread("coord", "調整役", "blocked"), cards: [...cardsOf(events).values()] };
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 1, ask: 1, stop: 0, delivery: 0 };
  const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
  try {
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
        coordinator: { agent: "claude", model: null, effort: null },
      },
      [base + "/threads/coord"]: response(coord, events),
    });
    await page.goto(workspace);
    const main = page.locator(".pane-main");
    await expect(main.getByText(/記憶の削除依頼\s*migration/)).toBeVisible();
    const card = main.locator('[data-card="c-41"]');
    await expect(card.getByText("確認カード", { exact: true })).toBeVisible();
    await expect(card).toContainText("外部資料の参照あり");
    await expect(card).toContainText("旧環境への接続手順");
    await expect(card).toContainText("削除する");
    await expect(card).toContainText("残す");
    await card.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    return await page.screenshot();
  } finally {
    await page.close();
  }
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const desktop = await shoot(browser, 1280);
  const mobile = await shoot(browser, 390);
  const sheet = await browser.newPage({ viewport: { width: 1686, height: 844 } });
  try {
    await sheet.setContent(
      "<style>body{margin:0;display:flex;gap:16px;background:#555}</style>" +
        [desktop, mobile].map((png) => `<img src="data:image/png;base64,${png.toString("base64")}">`).join(""),
    );
    await sheet.locator("img").evaluateAll((images) =>
      Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
    );
    return await sheet.screenshot();
  } finally {
    await sheet.close();
  }
}
