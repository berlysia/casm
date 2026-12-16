// A delivery the hub takes in alone, before and after it reads as such: the coordinator's
// conversation, the thread list, "あなたの確認待ち" and the phone's list tab count, side by side
// with one that needs the person. Each row: 1440px with no thread open, then 390px on the
// conversation tab and on the list tab, the same tabs before and after.
// After: the list says the same grey wait even for the one the hub holds in its queue, groups
// both apart from "確認待ち", and the wait wraps only before its bracket.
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
const checking: DeliveryStatus = {
  ...manual,
  automation: { state: "excluded", reason: "最新コミットの verify が通過していません" },
};
// Nothing left but the hub's next pass: the longest wait, on a long title, at 390px.
const queued: DeliveryStatus = { ...manual, automation: { state: "waiting" } };
const fixed = (delivery: DeliveryStatus, wait: string): DeliveryStatus => ({
  ...delivery,
  auto: wait,
  label: autoDeliveryLabel(wait),
});

function threads(after: boolean): ThreadView[] {
  return [
    thread("coord", "調整役", "idle"),
    {
      ...thread("t-a1b362de", "main を取り込み直して検査を待つ自動取り込みの案件", "review_ready"),
      branch: "casm/a1b362de",
      delivery: after ? fixed(checking, "検査待ち") : checking,
    },
    {
      ...thread(
        "t-5c7d9e21",
        "検査を通って取り込みの順番を待つ、題名がとても長い自動取り込みの案件",
        "review_ready",
      ),
      branch: "casm/5c7d9e21",
      delivery: after ? fixed(queued, "取り込みの順番待ち") : queued,
    },
    {
      ...thread("t-0be1d0c3", "納品前確認つきで本人の承認を待つ案件", "review_ready"),
      branch: "casm/0be1d0c3",
      delivery: manual,
      deliveryHold: { origin: "human", reason: "画面を本人が確認", at, seq: 5 },
    },
  ];
}

async function shoot(page: Page, list: ThreadView[], width: number, after: boolean) {
  const [, auto, long, held] = list as [ThreadView, ThreadView, ThreadView, ThreadView];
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
  const pictures: string[] = [];
  const main = page.locator(".pane-main");
  const slim = main.locator(`[data-card="delivery:${auto.thread}"]`);
  const queuedLine = main.locator(`[data-card="delivery:${long.thread}"]`);
  await expect(main.locator(`[data-card="delivery:${held.thread}"]`)).toBeVisible();
  await expect(main.getByRole("button", { name: /承認\s*1(?!\d)/ })).toBeVisible();
  if (after) {
    // 1: one grey line that says what it waits for, no approval button or amber frame.
    for (const [line, wait] of [
      [slim, "検査待ち"],
      [queuedLine, "取り込みの順番待ち"],
    ] as const) {
      const label = line.locator(".delivery-auto-label");
      await expect(label).toHaveText(autoDeliveryLabel(wait));
      await expect(line).toHaveClass(/delivery-auto-wait/);
      await expect(line).not.toHaveClass(/sys-ok/);
      await expect(line.getByRole("button", { name: "納品案を確認" })).toHaveCount(0);
      await expect(line.locator(".card-delivery")).toHaveCount(0);
      // 4: the long wait stays whole inside the line, even at 390px.
      expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      // It wraps only before its bracket: each part keeps to one line, never 「検 / 査待ち」.
      for (const part of await label.locator(".auto-wait-part").all())
        expect(
          await part.evaluate(
            (el) => new Set(Array.from(el.getClientRects(), (rect) => Math.round(rect.top))).size,
          ),
        ).toBe(1);
      const box = (await line.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
  } else {
    await expect(slim.getByRole("button", { name: "納品案を確認" })).toBeVisible();
  }
  if (width > 600) {
    const quick = page.locator(".quick-list");
    // 3: before, the one waiting for its check waits on the person; after, only the held one.
    // The client already counts the queued one as the hub's work, before and after.
    await expect(quick.getByText(auto.title!)).toHaveCount(after ? 0 : 1);
    await expect(quick.getByText(long.title!)).toHaveCount(0);
    await expect(quick.getByText(held.title!)).toBeVisible();
  } else {
    await expect(page.getByRole("tab", { name: /調整役/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    pictures.push((await page.screenshot()).toString("base64"));
    const listTab = page.getByRole("tab", { name: /スレッド一覧/ });
    await listTab.click();
    await expect(listTab).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".pane-list")).toBeVisible();
    // 4: the list tab counts only what needs the person.
    await expect(listTab.locator(".tab-badge")).toHaveText(after ? "1" : "2");
  }
  // 2: the list says what the automatic one waits for.
  const rowOf = (view: ThreadView) =>
    page.locator(".pane-list .thread-row", { hasText: view.title! });
  const row = rowOf(auto);
  const longRow = rowOf(long);
  await expect(row).toContainText(after ? autoDeliveryLabel("検査待ち") : "未納品（承認待ち）");
  await expect(row).toHaveClass(after ? /^(?!.*needs-you)/ : /needs-you/);
  const groups = page.locator(".pane-list .group .group-head");
  await expect(groups).toHaveCount(2);
  if (after) {
    // 1: the one the hub holds in its queue reads the same grey wait, not "自動取り込み待ち…".
    for (const [line, wait] of [
      [row, "検査待ち"],
      [longRow, "取り込みの順番待ち"],
    ] as const) {
      const badge = line.locator(".auto-wait-badge");
      await expect(badge).toHaveText(autoDeliveryLabel(wait));
      await expect(badge).toContainClass("bg-[var(--bg-subtle)] text-[var(--muted)]");
      await expect(line.locator(".thread-processing")).toHaveCount(0);
      const box = (await badge.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
    // 2: both sit apart from "確認待ち", which counts only the held one, as the tab does.
    await expect(groups.filter({ hasText: /^自動で入る2 件$/ })).toHaveCount(1);
    const attention = page.locator(".pane-list .group-attention");
    await expect(attention.locator(".group-head")).toHaveText(/^確認待ち1 件$/);
    await expect(attention.locator(".thread-row")).toContainText(held.title!);
  } else {
    await expect(longRow.locator(".thread-processing")).toHaveText("自動取り込み待ち…");
    await expect(groups.filter({ hasText: /^確認待ち2 件$/ })).toHaveCount(1);
    await expect(groups.filter({ hasText: /^処理中1 件$/ })).toHaveCount(1);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    width,
  );
  pictures.push((await page.screenshot()).toString("base64"));
  return pictures;
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const rows: { title: string; pictures: string[] }[] = [];
  for (const [title, after] of [
    ["変更前: 自動で入る案件が承認待ちに見える（1440px、390px の会話、390px の一覧）", false],
    [
      "変更後: 自動で入る案件は一覧でも灰色の「自動で入ります（何を待つか）」で別の組になる（同じ並び）",
      true,
    ],
  ] as const) {
    const pictures: string[] = [];
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
      try {
        pictures.push(...(await shoot(page, threads(after), width, after)));
      } finally {
        await page.close();
      }
    }
    rows.push({ title, pictures });
  }
  const sheet = await browser.newPage({ viewport: { width: 2280, height: 844 } });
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
