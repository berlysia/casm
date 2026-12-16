import { expect, test, type Page } from "@playwright/test";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import {
  at,
  base,
  event,
  project,
  response,
  serveWorkspace,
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
  timezoneId: "Asia/Tokyo",
});

const id = "t-0000000f";
const title = "一覧の配色を調整";
const first = "取り込み前に配色を確認してください。";
const next = "小さい画面でも確認してください。";

async function fixture(page: Page) {
  const coord = thread("coord", "調整役", "idle");
  const worker = thread(id, title, "review_ready");
  const notice = event(3, "message", {
    thread: id,
    from: "coord",
    notice: true,
    text: "見出しの変更が main に入りました。",
  });
  worker.undelivered = [
    event(1, "message", { thread: id, from: "coord", text: first }),
    event(2, "message", { thread: id, origin: "human", text: next }),
  ];
  worker.notices = [notice];
  const events = [...worker.undelivered, notice];
  const threads = [coord, worker];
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
    {
      running: true,
      ssh: null,
      maxConcurrent: 1,
      activeCount: 1,
      activeWorkers: [
        {
          project,
          thread: "t-00000001",
          title: "検索の修正",
          agent: "codex",
          casmId: "one",
          slot: "work",
        },
      ],
    },
  );
  const service = { running: true, generation: "a", updateAvailable: false, gitHead: null };
  await serveWorkspace(page, {
    "/api/projects": [{ name: project, cards: 0, threads: 1, open: 1, outstanding: [] }],
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/inbox"]: {
      threads,
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/diagnostics"]: diagnostics,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/decisions/summary"]: { counts: { total: 0, ask: 0, delivery: 0, stop: 0 } },
    [base + "/threads/coord"]: response(coord, []),
    [base + "/threads/" + id]: response(worker, events),
  });
}

for (const width of [390, 1440]) {
  test(`pending input and a non-blocking notice at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await fixture(page);
    await page.goto(workspace);
    if (width === 390) await page.getByRole("tab", { name: /スレッド一覧/ }).click();
    const row = page
      .getByRole("region", { name: "スレッド一覧" })
      .getByRole("link")
      .filter({ hasText: title });
    await expect(row).toContainText("届け待ち 2 件 · 同時実行枠待ち");
    await expect(row).toContainText(first);
    await expect(row).toContainText(/10:42:00 から.*調整役/);
    await row.screenshot({
      path: info.outputPath(`pending-list-${width}.png`),
      animations: "disabled",
    });
    await row.click();
    const pane = page.getByRole("region", { name: "スレッドの会話" });
    const banner = pane.getByRole("region", { name: "状態と届け待ち" });
    await expect(banner).toContainText(first);
    await expect(banner).toContainText("同時実行数の上限に達しています");
    await expect(banner).toContainText("届け待ち 2 件");
    const more = banner.locator("summary");
    await expect(more).toHaveText("ほか 1 件の届け待ち");
    const notice = pane.locator(".msg").filter({ hasText: "調整役からの参考連絡" });
    await expect(notice).toContainText("次の再開時に配達・納品は止めません");
    await notice.screenshot({
      path: info.outputPath(`pending-notice-${width}.png`),
      animations: "disabled",
    });
    await more.click();
    await expect(banner.getByText(next, { exact: false })).toBeVisible();
    await banner.screenshot({
      path: info.outputPath(`pending-banner-${width}.png`),
      animations: "disabled",
    });
  });
}
