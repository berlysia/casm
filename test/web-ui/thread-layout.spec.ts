import { test, expect } from "@playwright/test";
import {
  base,
  thread,
  workspace,
  serveWorkspace,
  response,
  staticHash,
  event,
} from "./shot-fixture.ts";
for (const [width, height] of [
  [390, 844],
  [375, 667],
  [1366, 850],
  [1440, 900],
] as const) {
  test(`working thread keeps the conversation visible at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    const coord = thread("coord", "調整役", "idle");
    const worker = {
      ...thread(
        "t-00000001",
        "WebUIからの配信版の遅れ表示と casm upgrade 相当の更新・再起動",
        "working",
      ),
      tainted: true,
      branch: "casm/11d16ce0",
    };
    const system = { running: true, generation: "A", gitHead: null, updateAvailable: false };
    await serveWorkspace(page, {
      [base + "/inbox"]: {
        hub: { running: true },
        threads: [coord, worker],
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/diagnostics"]: null,
      [base + "/memory"]: { topics: [] },
      [base + "/files"]: { files: [] },
      [base + "/decisions/summary"]: {
        counts: { total: 0, stop: 0, ask: 0, delivery: 0 },
        cursor: 1,
      },
      [base + "/threads/coord"]: response(coord, [
        event(1, "message", {
          origin: "human",
          text: "配信版の遅れを表示して、WebUI から更新できるようにしたい。",
        }),
        event(2, "reply", { tainted: true, text: "Codex に実装と画面の確認を依頼しました。" }),
      ]),
      [base + "/threads/" + worker.thread]: {
        ...response(worker, [
          event(3, "message", {
            origin: "human",
            thread: worker.thread,
            text: "更新と再起動を実装してください。",
          }),
        ]),
        diff: { branch: worker.branch, patch: "", files: "", truncated: false, uncommitted: 9 },
      },
      "/api/system": { staticHash, web: system, hub: system },
    });
    const live = {
      running: true,
      steps: [],
      text: "更新処理を実装しました。未コミットの変更がある場合は更新を止めます。\n\n操作テストが通りました。幅 360 px で再起動ボタンの文字が折り返すので、配置を調整しています。",
    };
    await page.route("**/live", (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: "retry: 600000\n\nevent: live\ndata: " + JSON.stringify(live) + "\n\n",
      }),
    );
    await page.goto(workspace + "/t/" + worker.thread);
    const pane = page.locator(".pane-sub");
    await expect(pane.locator(".working")).toBeVisible();
    await expect(pane.getByText(/操作テスト/)).toHaveCount(0);
    await expect(page.getByText(/外を読んだ|外部参照あり/)).toHaveCount(0);
    const scroll = pane.locator(".chat-scroll");
    await page.screenshot({ path: info.outputPath("thread.png") });
    expect((await scroll.boundingBox())!.height).toBeGreaterThan(height - 370);
    const summary = pane.locator(".compact-progress summary");
    await summary.click();
    await expect(pane.locator(".delivery-reason")).toBeVisible();
    await summary.click();
    await pane.getByRole("tab", { name: /未コミット 9件/ }).click();
    await expect(pane.locator(".diff-summary")).toContainText("取り込み対象には含まれません");
  });
}
