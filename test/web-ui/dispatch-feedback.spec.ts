import { test, expect } from "@playwright/test";
import {
  base,
  event,
  workspace,
  response,
  serveWorkspace,
  shots,
  staticHash,
  thread,
} from "./shot-fixture.ts";
test.use({
  browserName: "firefox",
  launchOptions: process.env.FIREFOX_BIN ? { executablePath: process.env.FIREFOX_BIN } : {},
});

for (const width of [1440, 390])
  test("dispatch failure in the conversation at " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const coord = thread("coord", "調整役", "idle");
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
    ];
    await serveWorkspace(page, {
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/diagnostics"]: null,
      [base + "/files"]: { files: [] },
      [base + "/memory"]: { topics: [] },
      [base + "/decisions"]: { items: [], counts: { total: 0 } },
      [base + "/decisions/summary"]: { counts: { total: 0 } },
      [base + "/inbox"]: {
        threads: [coord],
        hub: service,
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/threads/coord"]: response(coord, events),
    });
    await page.goto(workspace);
    const notice = page.locator(".pane-main").getByText(/追加の依頼.*受理されませんでした/);
    await expect(notice).toBeVisible();
    await expect(notice).toBeInViewport();
    if (process.env.CASM_CAPTURE_DISPATCH)
      await page.screenshot({
        path: new URL("dispatch-feedback-" + width + ".png", shots).pathname,
        animations: "disabled",
      });
  });
