import { expect, test, type Page } from "@playwright/test";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import type { DeliveryStatus } from "../../src/project/types.ts";
import type { DiagnosticsResponse } from "../../src/project/web/types.ts";
import {
  at,
  base,
  event,
  project,
  response,
  serveWorkspace,
  shots,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

test.use({
  browserName: process.env.CASM_TEST_CHROMIUM ? "chromium" : "firefox",
  launchOptions:
    !process.env.CASM_TEST_CHROMIUM && process.env.FIREFOX_BIN
      ? { executablePath: process.env.FIREFOX_BIN }
      : {},
  colorScheme: "light",
  hasTouch: true,
});

const workerId = "t-00000001";
const title = "スマートフォンの調整役ペインでスレッド作成の履歴と納品待ちの状況を読みやすくする";
const request = "小さい端末で横スクロールが発生しないように長いスレッド名と件数表示を確認する";

async function fixture(page: Page, running = true) {
  const human = event(4, "message", { origin: "human", text: "狭い画面でも履歴を読みたい。" });
  const report = event(5, "report", { about: workerId, state: "working" });
  const coord = { ...thread("coord", "調整役", "idle"), undelivered: [human, report] };
  const delivery: DeliveryStatus = {
    stage: "conflict",
    label: "統合待ち",
    next: "競合を解消する",
    owner: "worker",
    reason: "表示の変更が重なっています。",
  };
  const workers = [
    { ...thread(workerId, title, "idle"), createdSeq: 2, delivery },
    { ...thread("t-00000002", "キーボード操作の確認", "idle"), createdSeq: 3, delivery },
  ];
  const events = [
    event(1, "post", { text: "表示の修正とキーボード操作の確認を進めます。" }),
    human,
    report,
    event(6, "thread.requested", { title: request, agent: "codex" }),
    event(7, "thread.requested", { title: "納品時の表示を確認する", agent: "codex" }),
  ];
  const threads = [coord, ...workers];
  const hub: DiagnosticsResponse["hub"] = {
    running,
    ssh: null,
    activeCount: 0,
    maxConcurrent: 3,
    activeWorkers: [],
  };
  const diagnostics = diagnoseProject(
    {
      schemaVersion: 1,
      name: project,
      repo: "/work/demo",
      createdAt: at,
      coordinator: "codex",
      agents: ["codex"],
      autonomy: { coordinatorTurns: 4, threadSendsPerDay: 10 },
    },
    events,
    threads,
    hub,
    [],
  );
  const service = { running: true, generation: "a", updateAvailable: false, gitHead: null };
  await serveWorkspace(page, {
    "/api/projects": [{ name: project, cards: 0, threads: 2, open: 2, outstanding: [] }],
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/inbox"]: {
      hub: { running },
      threads,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/diagnostics"]: diagnostics,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/threads/coord"]: response(coord, events),
    [base + "/threads/" + workerId]: response(workers[0]!, []),
  });
}

async function horizontalOverflow(page: Page) {
  return page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth));
}

async function capture(page: Page, name: string) {
  if (process.env.CASM_CAPTURE_COORDINATOR_SHOTS)
    await page.screenshot({ path: new URL(name + ".png", shots).pathname, animations: "disabled" });
}

for (const width of [360, 390]) {
  test(`coordinator status and thread titles stay compact at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 780 });
    await fixture(page);
    await page.goto(workspace);
    const pane = page.getByRole("region", { name: "調整役との会話" });
    const status = pane.getByRole("region", { name: "状態と届け待ち" });
    const summary = status.locator("summary");
    const scroll = pane.locator(".conversation-scroll");
    const row = scroll.getByRole("separator").filter({ hasText: title });
    const openThread = row.getByRole("button", { name: title, exact: true });
    const deliveries = status.getByRole("list", { name: "未納品" });
    const queue = status.locator('[aria-label="届け待ちの内訳"]');
    const requested = scroll.locator(".thread-start-request").filter({ hasText: request });

    // The selected tab names the pane, so on a phone its head keeps one line and no frame.
    const head = pane.locator(".pane-head");
    await expect(pane.getByRole("heading", { name: "調整役" })).toBeAttached();
    // The short word on screen must not join the name, or a reader hears both.
    const detail = pane.getByRole("checkbox", { name: "詳細ログを表示", exact: true });
    await expect(detail).toBeVisible();
    await expect(detail).toHaveAccessibleName("詳細ログを表示");
    const toggle = head.locator(".toggle-label");
    expect((await toggle.boundingBox())!.width).toBeGreaterThan(
      (await detail.boundingBox())!.width + 16,
    );
    expect((await head.boundingBox())!.height).toBeLessThanOrEqual(44);
    expect(await head.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    const paneBox = (await pane.boundingBox())!;
    expect(paneBox.x).toBe(0);
    expect(paneBox.width).toBe(width);

    await expect(summary).toContainText("未納品 2 件");
    await expect(summary).toContainText("届け待ち 2 件");
    await expect(deliveries).toBeHidden();
    await expect(queue).toBeHidden();
    await expect(openThread).toBeInViewport();
    const statusHeight = (await status.boundingBox())!.height;
    const closedHeight = (await scroll.boundingBox())!.height;
    const rowHeight = (await row.boundingBox())!.height;
    expect(statusHeight).toBeLessThanOrEqual(44);
    expect(closedHeight).toBeGreaterThanOrEqual(390);
    expect(rowHeight).toBeLessThanOrEqual(34);
    // The reason for the wait has its own lines below; the request itself stays on one.
    await expect(requested.locator(".thread-start-wait")).toBeVisible();
    const line = await requested
      .locator("summary > :not(.thread-start-wait)")
      .evaluateAll((parts) => {
        const boxes = parts.map((part) => part.getBoundingClientRect());
        return Math.max(...boxes.map((b) => b.bottom)) - Math.min(...boxes.map((b) => b.top));
      });
    expect(line).toBeLessThanOrEqual(30);
    await expect(summary).toHaveCSS("display", "flex");
    await expect(requested.locator("summary")).toHaveCSS("display", "flex");
    await expect(row).toContainText("codex");
    await expect(row.locator("time")).toBeVisible();
    for (const label of [openThread, requested.locator("summary .thread-start-title")]) {
      await expect(label).toHaveCSS("white-space", "nowrap");
      await expect(label).toHaveCSS("overflow-x", "hidden");
      await expect(label).toHaveCSS("text-overflow", "ellipsis");
      expect(await label.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
        true,
      );
    }
    expect(await horizontalOverflow(page)).toBe(0);
    await capture(page, `coordinator-compact-${width}`);

    await summary.click();
    await expect(deliveries.getByRole("listitem")).toHaveCount(2);
    await expect(deliveries.getByRole("button", { name: title, exact: true })).toBeVisible();
    await expect(deliveries.getByText(/競合を解消する/).first()).toBeVisible();
    await expect(queue.getByText("あなたの発言 1")).toBeInViewport();
    await expect(queue.getByText("スレッド報告 1")).toBeInViewport();
    await expect(status.getByText("起票予定のスレッド 2 件")).toBeVisible();
    const expandedHeight = (await scroll.boundingBox())!.height;
    expect(expandedHeight).toBeGreaterThan(160);
    expect(expandedHeight).toBeLessThan(closedHeight);
    expect(await horizontalOverflow(page)).toBe(0);
    await capture(page, `coordinator-expanded-${width}`);
    await summary.click();
    await expect(deliveries).toBeHidden();
    expect((await scroll.boundingBox())!.height).toBeCloseTo(closedHeight);
    console.log({
      width,
      statusHeight,
      closedHeight,
      expandedHeight,
      rowHeight,
      horizontalOverflow: 0,
    });

    await requested.locator("summary").press("Enter");
    await expect(requested.locator("p")).toHaveText(request);
    await expect(requested.locator("p")).toBeVisible();
    expect(await horizontalOverflow(page)).toBe(0);
    await requested.locator("summary").press("Enter");
    await expect(requested.locator("p")).toBeHidden();
    await openThread.click();
    const worker = page.getByRole("region", { name: "スレッドの会話" });
    await expect(worker.getByRole("heading", { name: title })).toBeVisible();
  });
}

test("a stopped hub still offers recovery while the coordinator status is collapsed", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await fixture(page, false);
  await page.goto(workspace);
  const status = page.getByRole("region", { name: "状態と届け待ち" });
  await expect(status.getByText("Hub が停止しています", { exact: true })).toBeVisible();
  await expect(status.getByRole("button", { name: "hub を起動する" })).toBeVisible();
  await expect(status.locator("summary")).toContainText("届け待ち 2 件");
  await expect(status.getByRole("list", { name: "未納品" })).toBeHidden();
  expect(await horizontalOverflow(page)).toBe(0);
});

test("the narrow thread pane shows the short word without adding it to the detail name", async ({
  page,
}) => {
  // Between 760px and 1099px the thread pane takes about half the width, so its toolbar hides
  // the label and shows only the short word.
  await page.setViewportSize({ width: 900, height: 780 });
  await fixture(page);
  await page.goto(workspace);
  const coordinator = page.getByRole("region", { name: "調整役との会話" });
  await coordinator
    .locator(".conversation-scroll")
    .getByRole("separator")
    .filter({ hasText: title })
    .getByRole("button", { name: title, exact: true })
    .click();
  const worker = page.getByRole("region", { name: "スレッドの会話" });
  await expect(worker.getByRole("heading", { name: title })).toBeVisible();
  const toolbar = worker.locator(".sub-toolbar");
  expect((await toolbar.boundingBox())!.width).toBeLessThanOrEqual(470);
  const toggle = toolbar.locator(".toggle-label");
  await expect(toggle.locator("span")).toHaveCSS("width", "1px");
  const shown = await toggle.evaluate((element) => getComputedStyle(element, "::after").content);
  expect(shown).toContain("ログ");
  const detail = toolbar.getByRole("checkbox", { name: "詳細ログを表示", exact: true });
  await expect(detail).toBeVisible();
  await expect(detail).toHaveAccessibleName("詳細ログを表示");
  expect((await toggle.boundingBox())!.width).toBeGreaterThan(
    (await detail.boundingBox())!.width + 16,
  );
  expect(await horizontalOverflow(page)).toBe(0);
});

test("the coordinator head keeps its title, labels and frame on a wide screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fixture(page);
  await page.goto(workspace);
  const pane = page.getByRole("region", { name: "調整役との会話" });
  await expect(pane.getByRole("heading", { name: "調整役" })).toBeVisible();
  expect((await pane.locator(".pane-title").boundingBox())!.width).toBeGreaterThan(40);
  await expect(pane.locator(".pane-head .toggle-label span")).toBeVisible();
  await expect(pane).toHaveCSS("border-left-width", "1px");
  await capture(page, "coordinator-head-1440");
});
