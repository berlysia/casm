import { diagnoseProject } from "../../src/project/diagnostics.ts";
import { test, expect } from "@playwright/test";
import {
  base,
  at,
  project,
  event,
  workspace,
  response,
  serveWorkspace,
  shots,
  staticHash,
  thread,
} from "./shot-fixture.ts";
test.use({
  browserName: process.env.CASM_TEST_CHROMIUM ? "chromium" : "firefox",
  launchOptions:
    !process.env.CASM_TEST_CHROMIUM && process.env.FIREFOX_BIN
      ? { executablePath: process.env.FIREFOX_BIN }
      : {},
});

for (const width of [1440, 390])
  test("dispatch failure in the conversation at " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const coord = thread("coord", "調整役", "idle");
    const recipient = thread("t-0123abcd", "資料の受け渡し", "failed");
    const running = thread("t-0123abce", "比較結果の整理", "working");
    running.createdSeq = 5;
    running.requestSeq = 4;
    const threads = [coord, recipient, running];
    const service = { running: true, generation: "a", updateAvailable: false };
    const events = [
      event(1, "message", { origin: "human", text: "比較資料を担当に渡してください。" }),
      event(2, "reply", { text: "資料の受け渡しを手配します。" }),
      event(3, "protocol.rejected", {
        feedback: true,
        action: "thread.send",
        target: "t-0123abcd",
        reason: "起動またはスレッド自体が失敗したため再開できません",
      }),
      event(4, "thread.requested", { title: running.title, agent: "codex" }),
      event(5, "thread.created", { thread: running.thread, requestSeq: 4, origin: "hub" }),
      event(6, "thread.requested", { title: "資料の再確認", agent: "codex" }),
    ];
    const diagnostics = diagnoseProject(
      {
        schemaVersion: 1,
        name: project,
        repo: "/demo",
        createdAt: at,
        coordinator: "codex",
        agents: ["codex"],
        autonomy: { coordinatorTurns: 4, threadSendsPerDay: 10 },
      },
      events,
      threads,
      { running: true, ssh: null, activeCount: 1, maxConcurrent: 1, activeWorkers: [] },
    );
    await serveWorkspace(page, {
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/diagnostics"]: diagnostics,
      [base + "/files"]: { files: [] },
      [base + "/memory"]: { topics: [] },
      [base + "/decisions"]: { items: [], counts: { total: 0 } },
      [base + "/decisions/summary"]: { counts: { total: 0 } },
      [base + "/inbox"]: {
        threads,
        hub: service,
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/threads/coord"]: response(coord, events),
    });
    await page.goto(workspace);
    const notice = page.locator(".pane-main").getByText(/追加の依頼.*受理されませんでした/);
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(recipient.title);
    await expect(notice).toContainText("調整役が依頼先を確認");
    await expect(page.locator(".pane-main .chat")).not.toContainText("thread.created");
    const rows = page.locator(".pane-main .thread-start-request");
    await expect(rows.filter({ hasText: running.title })).not.toContainText("起票待ち");
    const wait = rows.filter({ hasText: "資料の再確認" }).locator("summary");
    await expect(wait).toContainText("起票待ち");
    await expect(wait).toContainText("枠が空き次第");
    await expect(wait).toContainText("自動");
    await expect(wait).toBeInViewport();
    await expect(notice).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    if (process.env.CASM_CAPTURE_DISPATCH)
      await page.screenshot({
        path: new URL("dispatch-feedback-" + width + ".png", shots).pathname,
        animations: "disabled",
      });
  });
