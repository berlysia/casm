// A delivery the hub takes in alone, before and after it reads as such: the coordinator's
// conversation, the thread list, "あなたの確認待ち" and the phone's list tab count, side by side
// with one that needs the person. Each row: 1440px with no thread open, then 390px on the list.
import { expect, type Browser, type Page } from "@playwright/test";
import { autoDeliveryLabel } from "../../src/project/auto-delivery.ts";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import type { DeliveryStatus, ThreadView } from "../../src/project/types.ts";
import {
  at,
  base,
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
  automation: { state: "excluded", reason: "納品前確認を指定中: 画面を本人が確認" },
};
// The branch took in main again; the hub delivers it once the new head passes its check.
const waiting: DeliveryStatus = {
  ...manual,
  automation: { state: "excluded", reason: "最新コミットの verify が通過していません" },
};
const after: DeliveryStatus = {
  ...waiting,
  auto: "検査待ち",
  label: autoDeliveryLabel("検査待ち"),
};

function threads(delivery: DeliveryStatus): ThreadView[] {
  return [
    thread("coord", "調整役", "idle"),
    {
      ...thread("t-a1b362de", "main を取り込み直して検査を待つ自動取り込みの案件", "review_ready"),
      branch: "casm/a1b362de",
      delivery,
    },
    {
      ...thread("t-0be1d0c3", "納品前確認つきで本人の承認を待つ案件", "review_ready"),
      branch: "casm/0be1d0c3",
      delivery: manual,
      deliveryHold: { origin: "human", reason: "画面を本人が確認", at, seq: 5 },
    },
  ];
}

async function shoot(page: Page, list: ThreadView[], width: number, fixed: boolean) {
  const [, auto, held] = list as [ThreadView, ThreadView, ThreadView];
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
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
    list,
    { running: true, ssh: null, maxConcurrent: null, activeCount: 0, activeWorkers: [] },
  );
  diagnostics.threads[held.thread]!.verifyState = "passed";
  await serveWorkspace(page, {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/diagnostics"]: diagnostics,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/decisions/summary"]: {
      counts: { total: 1, ask: 0, stop: 0, delivery: 1 },
      cursor: 0,
    },
    [base + "/inbox"]: {
      threads: list,
      approvalThreads: [held.thread],
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    ...Object.fromEntries(list.map((t) => [base + "/threads/" + t.thread, response(t, [])])),
  });
  await page.goto(workspace);
  const main = page.locator(".pane-main");
  const slim = main.locator(`[data-card="delivery:${auto.thread}"]`);
  await expect(main.locator(`[data-card="delivery:${held.thread}"]`)).toBeVisible();
  await expect(main.getByRole("button", { name: /承認\s*1(?!\d)/ })).toBeVisible();
  const listTab = page.getByRole("tab", { name: /スレッド一覧/ });
  if (width > 600) {
    const quick = page.locator(".quick-list");
    if (fixed) {
      // 1: one quiet line, no approval button or amber frame.
      await expect(slim).toContainText(autoDeliveryLabel("検査待ち"));
      await expect(slim.getByRole("button", { name: "納品案を確認" })).toHaveCount(0);
      await expect(slim.locator(".card-delivery")).toHaveCount(0);
      // 3: only the held one waits on the person.
      await expect(quick.getByText(auto.title!)).toHaveCount(0);
    } else {
      await expect(slim.getByRole("button", { name: "納品案を確認" })).toBeVisible();
      await expect(quick.getByText(auto.title!)).toBeVisible();
    }
    await expect(quick.getByText(held.title!)).toBeVisible();
  } else {
    await listTab.click();
  }
  // 2: the list says what the automatic one waits for.
  const row = page.locator(".pane-list .thread-row", { hasText: auto.title! });
  await expect(row).toContainText(fixed ? autoDeliveryLabel("検査待ち") : "未納品（承認待ち）");
  await expect(row).toHaveClass(fixed ? /^(?!.*needs-you)/ : /needs-you/);
  if (width <= 600)
    // 4: the list tab counts only what needs the person.
    await expect(listTab.locator(".tab-badge")).toHaveText(fixed ? "1" : "2");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    width,
  );
  return (await page.screenshot()).toString("base64");
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const rows: { title: string; pictures: string[] }[] = [];
  for (const [title, delivery, fixed] of [
    ["変更前: 自動で入る案件が承認待ちに見える", waiting, false],
    ["変更後: 自動で入る案件は待っているものだけを示す", after, true],
  ] as const) {
    const pictures: string[] = [];
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
      try {
        pictures.push(await shoot(page, threads(delivery), width, fixed));
      } finally {
        await page.close();
      }
    }
    rows.push({ title, pictures });
  }
  const sheet = await browser.newPage({ viewport: { width: 1860, height: 844 } });
  try {
    await sheet.setContent(
      "<style>body{margin:0;background:#555;color:#fff;font:600 20px sans-serif}" +
        "h2{margin:8px 12px;font-size:20px}div{display:flex;gap:16px;align-items:flex-start}</style>" +
        rows
          .map(
            (row) =>
              "<h2>" +
              row.title +
              "</h2><div>" +
              row.pictures.map((png) => '<img src="data:image/png;base64,' + png + '">').join("") +
              "</div>",
          )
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
