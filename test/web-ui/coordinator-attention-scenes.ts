// The top of the coordinator's conversation while the person owes it an answer and a delivery
// approval and other threads wait for delivery, at desktop and phone widths.
import { expect, type Browser } from "@playwright/test";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import type { Card, DeliveryStatus } from "../../src/project/types.ts";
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

const review = { head: "44beff84884717fdd7536863b78d69960e90cc07", at, checks: "報告とテスト" };
const manual: DeliveryStatus = {
  stage: "review",
  owner: "人",
  label: "未納品（承認待ち）",
  next: "納品案を確認する",
  reason: null,
  review,
  automation: { state: "excluded", reason: "納品前確認を指定中" },
};
const automatic: DeliveryStatus = {
  stage: "checks",
  owner: "hub",
  label: "未納品（チェック待ち）",
  next: "チェック待ち",
  reason: null,
  review,
  automation: { state: "running" },
};

const card: Card = {
  card: "c-40",
  seq: 40,
  thread: "coord",
  question: "引き継ぎ済みで閉じる条件を緩めますか",
  options: [
    { label: "緩める", consequence: "作業枝のない案件を調整役が閉じられます。" },
    { label: "今のまま", consequence: "本人が閉じます。" },
  ],
  recommended: 0,
  cardSha256: "hash-40",
  origin: "agent",
  about: null,
  irreversible: false,
  proceeding: false,
  tainted: false,
  answered: null,
  withdrawn: null,
};

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = { ...thread("coord", "調整役", "blocked"), cards: [card] };
  const held = {
    ...thread("t-0be1d0c3", "承認待ちの納品が main の更新で引っ込まないようにする", "review_ready"),
    branch: "casm/0be1d0c3",
    delivery: manual,
  };
  const others = Array.from({ length: 4 }, (_, i) => ({
    ...thread(`t-1a2b3c4${i}`, `自動で取り込む変更 ${i + 1}`, "review_ready"),
    branch: `casm/1a2b3c4${i}`,
    delivery: automatic,
  }));
  const threads = [coord, held, ...others];
  const events = [
    event(20, "message", { origin: "human", text: "通知を減らす案をまとめて" }),
    ...Array.from({ length: 6 }, (_, i) =>
      event(30 + i, "reply", {
        text: `経過 ${i + 1}: 判定の手直しを進めています。src/project/handoff.ts の判定が、セッションの記録を必ず求めるためです。`,
      }),
    ),
    event(40, "ask", { text: card.question }),
  ];
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 2, ask: 1, stop: 0, delivery: 1 };
  const diagnostics = diagnoseProject(
    {
      schemaVersion: 1,
      name: "workspace-ui",
      repo: "/work/project",
      createdAt: at,
      coordinator: "codex",
      agents: ["codex"],
      autonomy: { coordinatorTurns: 4, threadSendsPerDay: 10 },
    },
    [],
    threads,
    { running: true, ssh: null, maxConcurrent: null, activeCount: 0, activeWorkers: [] },
  );
  const pictures: string[] = [];
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
    try {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await serveWorkspace(page, {
        "/api/system": { staticHash, web: service, hub: service },
        "/api/models": { agents: [] },
        [base + "/diagnostics"]: diagnostics,
        [base + "/files"]: { files: [] },
        [base + "/memory"]: { topics: [] },
        [base + "/decisions/summary"]: { counts, cursor: 0 },
        [base + "/inbox"]: {
          threads,
          hub: service,
          replies: [],
          coordinator: { agent: "codex", model: null, effort: null },
        },
        [base + "/threads/coord"]: response(coord, events),
        ...Object.fromEntries(
          threads.slice(1).map((t) => [base + "/threads/" + t.thread, response(t, [])]),
        ),
      });
      await page.goto(workspace);
      const main = page.locator(".pane-main");
      await expect(main.locator('[data-card="c-40"]')).toBeVisible();
      // The open card and the approval fit on one status line with the delivery summary,
      // instead of a banner, the summary and a separate strip with the jump.
      const status = main.locator(".coordinator-status");
      await expect(status.locator(".delivery-banner")).toHaveCount(0);
      await expect(main.locator(".attention-banner")).toHaveCount(0);
      const line = status.locator(".coordinator-line");
      await expect(line.locator(".coordinator-alert")).toHaveText("回答待ち");
      const jump = line.getByRole("button", { name: "未回答の質問と納品の承認 2 件へ移動" });
      await expect(jump).toHaveText("質問 1・承認 1 へ移動");
      await expect(line.locator("summary")).toContainText("未納品 5 件");
      const height = (await line.boundingBox())!.height;
      if (height > (width > 600 ? 40 : 76))
        throw new Error(`回答待ちの行が幅 ${width}px で ${height}px あります`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      expect(errors).toEqual([]);
      pictures.push((await page.screenshot()).toString("base64"));
      await jump.click();
      await expect(main.locator('[data-card="c-40"]')).toBeInViewport();
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1846, height: 844 } });
  try {
    await sheet.setContent(
      "<style>body{display:flex;align-items:flex-start;gap:16px;margin:0;background:#555}</style>" +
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
