// The coordinator's conversation with automatic and manual deliveries, before and after 詳細.
import { expect, type Browser } from "@playwright/test";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import type { DeliveryStatus } from "../../src/project/types.ts";
import { base, response, serveWorkspace, staticHash, thread, workspace } from "./shot-fixture.ts";

const review = {
  head: "44beff84884717fdd7536863b78d69960e90cc07",
  at: "2026-12-08T10:42:00+09:00",
  checks: "報告とテストを確認",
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
const manual: DeliveryStatus = {
  stage: "review",
  owner: "人",
  label: "未納品（承認待ち）",
  next: "納品案を確認する",
  reason: null,
  review,
  automation: { state: "excluded", reason: "納品前確認を指定中: 画面を本人が確認" },
};

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = thread("coord", "調整役", "idle");
  const auto = {
    ...thread("t-2b50e680", "変更のないスレッドを、人の承認なしで閉じられるようにする", "review_ready"),
    branch: "casm/2b50e680",
    delivery: automatic,
  };
  const checked = {
    ...thread("t-a1b362de", "検査を通過した自動取り込みの案件", "review_ready"),
    branch: "casm/a1b362de",
    delivery: {
      ...manual,
      automation: { state: "excluded" as const, reason: "最新コミットの verify が通過していません" },
    },
  };
  const held = {
    ...thread("t-0be1d0c3", "承認待ちの納品が main の更新で引っ込まないようにする", "review_ready"),
    branch: "casm/0be1d0c3",
    delivery: manual,
  };
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 1, ask: 0, stop: 0, delivery: 1 };
  const diagnostics = diagnoseProject(
    {
      schemaVersion: 1,
      name: "workspace-ui",
      repo: "/work/project",
      createdAt: review.at,
      coordinator: "codex",
      agents: ["codex"],
      autonomy: { coordinatorTurns: 4, threadSendsPerDay: 10 },
    },
    [],
    [coord, auto, checked, held],
    { running: true, ssh: null, maxConcurrent: null, activeCount: 0, activeWorkers: [] },
  );
  diagnostics.threads[checked.thread]!.verifyState = "passed";
  diagnostics.threads[held.thread]!.verifyState = "passed";
  const pictures: string[] = [];
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
    try {
      await serveWorkspace(page, {
        "/api/system": { staticHash, web: service, hub: service },
        "/api/models": { agents: [] },
        [base + "/diagnostics"]: diagnostics,
        [base + "/files"]: { files: [] },
        [base + "/memory"]: { topics: [] },
        [base + "/decisions/summary"]: { counts, cursor: 0 },
        [base + "/inbox"]: {
          threads: [coord, auto, checked, held],
          approvalThreads: [held.thread],
          hub: service,
          replies: [],
          coordinator: { agent: "codex", model: null, effort: null },
        },
        [base + "/threads/coord"]: response(coord, []),
        [base + "/threads/" + auto.thread]: response(auto, []),
        [base + "/threads/" + checked.thread]: response(checked, []),
        [base + "/threads/" + held.thread]: response(held, []),
      });
      await page.goto(workspace);
      const main = page.locator(".pane-main");
      const slim = main.locator(`[data-card="delivery:${auto.thread}"]`);
      const card = main.locator(`[data-card="delivery:${held.thread}"]`);
      await expect(main.getByRole("button", { name: /承認\s*1(?!\d)/ })).toBeVisible();
      await expect(slim).toContainText("自動統合中");
      await expect(slim.getByRole("button", { name: /統合中…|納品案/ })).toHaveCount(0);
      await expect(card.getByRole("button", { name: "納品案を確認", exact: true })).toBeVisible();
      const height = (await slim.boundingBox())!.height;
      if (height > 48) throw new Error(`自動で取り込む納品の行が ${height}px あります`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      await expect(card.getByText("確認 通過")).toBeVisible();
      // Keep the collapsed card within two rows, including the verification badge.
      expect((await card.boundingBox())!.height).toBeLessThanOrEqual(84);
      const title = card.getByText(held.title, { exact: true });
      const link = card.getByRole("button", { name: "スレッドを開く" });
      await expect(link).toHaveText(held.thread);
      await expect(link.locator("svg")).toBeVisible();
      const nameBox = (await title.boundingBox())!;
      const linkBox = (await link.boundingBox())!;
      expect(nameBox.width).toBeGreaterThan(160);
      expect(nameBox.x + nameBox.width).toBeLessThanOrEqual(linkBox.x);
      expect(linkBox.y).toBeLessThan(nameBox.y + nameBox.height);
      expect(linkBox.y + linkBox.height).toBeGreaterThan(nameBox.y);
      expect(await link.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await expect(card.locator(".delivery-row-body")).toBeHidden();
      pictures.push((await page.screenshot()).toString("base64"));
      await card.getByRole("button", { name: "詳細" }).click();
      await expect(card.getByText(held.thread, { exact: true })).toHaveCount(1);
      await expect(card.getByText(/納品前確認を指定中/).first()).toBeVisible();
      await expect(card.getByRole("button", { name: "納品案を確認", exact: true })).toBeVisible();
      pictures.push((await page.screenshot()).toString("base64"));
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
