import { expect, test } from "@playwright/test";
import { readNotice } from "../../src/project/thread-state.ts";
import {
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
  browserName: "firefox",
  launchOptions: process.env.FIREFOX_BIN ? { executablePath: process.env.FIREFOX_BIN } : {},
  colorScheme: "dark",
});

for (const width of [1440, 390]) {
  test("shared read permission in list and detail at " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const coord = thread("coord", "調整役", "working");
    const worker = thread("t-00000001", "比較資料から改善点を整理", "blocked");
    worker.agent = "claude";
    const other = thread("t-00000002", "資料の索引を作成", "working");
    const readPath = "reports/analysis.md";
    const request = event(4, "message", {
      from: worker.thread,
      casmId: worker.casmId,
      turn: 1,
      readAction: "request",
      readPath,
      text: "比較資料の読み取りを申請しました。",
    });
    const events = [
      event(1, "thread.created", { agent: "codex", title: "調整役" }),
      event(2, "thread.created", {
        thread: worker.thread,
        agent: "claude",
        title: worker.title,
        brief: "比較資料を読み、改善点を整理してください。",
      }),
      event(3, "post", {
        thread: worker.thread,
        text: "比較資料を読むため、調整役に許可を申請しました。",
      }),
      request,
    ];
    const notice = readNotice(events, worker.thread, worker.casmId, 1, worker.state, [], new Set());
    expect(notice?.state).toBe("read_wait");
    if (notice) worker.readNotice = notice;
    const threads = [coord, worker, other];
    const service = { running: true, generation: "a", updateAvailable: false, gitHead: null };
    const responses: Record<string, unknown> = {
      "/api/projects": [{ name: project, cards: 0, threads: 2, open: 2, outstanding: [] }],
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/inbox"]: {
        hub: { running: true },
        threads,
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/diagnostics"]: { threads: {}, hub: { running: true } },
      [base + "/files"]: { files: [] },
      [base + "/memory"]: { topics: [] },
      [base + "/decisions/summary"]: {
        counts: { total: 0, ask: 0, delivery: 0, stop: 0 },
        cursor: 4,
      },
    };
    for (const view of threads)
      responses[base + "/threads/" + view.thread] = response(
        view,
        events.filter((e) => e.thread === view.thread),
      );
    await serveWorkspace(page, responses);
    await page.goto(workspace);
    if (width === 390) await page.getByRole("tab", { name: /スレッド一覧/ }).click();
    const row = page.getByRole("link").filter({ hasText: worker.title });
    await expect(row).toContainText(readPath);
    await expect(row).not.toHaveClass(/needs-you/);
    await row.click();
    const detail = page.getByRole("region", { name: "スレッドの会話" });
    const banner = detail.getByRole("region", { name: "状態と届け待ち" });
    await expect(banner).toContainText("調整役の許可");
    await expect(banner).toContainText("操作は不要");
    await expect(banner).toContainText(readPath);
    await expect(detail.locator(".thread-meta .badge").first()).toHaveText("許可待ち");
    await expect(banner).toHaveAttribute("data-attention", "auto");
    await expect(detail).not.toContainText("質問カードなし");
    if (process.env.CASM_CAPTURE_READ_SHOTS)
      await page.screenshot({
        path: new URL("shared-read-" + width + ".png", shots).pathname,
        animations: "disabled",
      });
  });
}
