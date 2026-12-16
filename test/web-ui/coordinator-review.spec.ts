import { test, expect } from "@playwright/test";
import { decisionsOf } from "../../src/project/derive.ts";
import { deliveryState } from "../../src/project/delivery-state.ts";
import type { SessionRecord } from "../../src/state.ts";
import {
  base,
  event,
  origin,
  project,
  response,
  serveWorkspace,
  shots,
  staticHash,
  thread,
} from "./shot-fixture.ts";

test.use({
  browserName: "firefox",
  launchOptions: process.env.FIREFOX_BIN ? { executablePath: process.env.FIREFOX_BIN } : {},
  colorScheme: "light",
});

for (const width of [1440, 390])
  test("coordinator review gates delivery at " + width + "px", async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const secure = origin.replace("http:", "https:");
    const workspace = secure + "/#/p/" + project;
    const coord = thread("coord", "調整役", "idle");
    const id = "t-0123abcd";
    const worker = {
      ...thread(id, "検索結果の配色を調整", "review_ready"),
      branch: "casm/palette",
    };
    const head = "f12a0d39" + "1".repeat(32);
    const checks = "報告・テスト通過・棚の画面を確認。並行作業との衝突なし";
    const reviewed = event(5, "thread.reviewed", { thread: id, from: "coord", head, checks });
    const report = event(4, "report", { origin: "hub", about: id, state: "review_ready" });
    const service = { running: true, generation: "a", updateAvailable: false };
    const responses: Record<string, unknown> = {
      "/api/system": { staticHash, web: service, hub: service },
      "/api/models": { agents: [] },
      [base + "/diagnostics"]: null,
      [base + "/files"]: { files: [] },
      [base + "/memory"]: { topics: [] },
      [base + "/inbox"]: {
        threads: [coord, worker],
        hub: service,
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/threads/coord"]: response(coord, [
        event(1, "message", { origin: "human", text: "検索結果の選択色を見やすくしてください。" }),
        event(2, "reply", {
          text: "配色の調整と、パソコン・スマートフォンでの表示確認を依頼しました。",
        }),
        report,
      ]),
    };
    function update(state: "before" | "after" | "changed") {
      const events = [
        event(3, "post", {
          thread: id,
          text: "選択中の行を濃い青に変更しました。表示テストは全件通過し、画面を棚に置きました。",
        }),
        report,
        ...(state === "before" ? [] : [reviewed]),
      ];
      worker.delivery = deliveryState(
        events,
        { worktree: { head: state === "changed" ? "b".repeat(40) : head } } as SessionRecord,
        worker.state,
      );
      worker.delivery!.automation = { state: "manual" };
      responses[base + "/threads/" + id] = response(worker, events);
      const queue = decisionsOf(events, [worker], {
        delivery: { mode: "manual" },
        spawnPolicy: "auto",
        autonomousSpawnLimit: 1,
        coordinatorTurns: 10,
      });
      responses[base + "/decisions"] = queue;
      responses[base + "/decisions/summary"] = { counts: queue.counts, cursor: queue.cursor };
    }
    async function capture(name: string) {
      if (process.env.CASM_CAPTURE_REVIEW)
        await page.screenshot({
          path: new URL("review-" + name + "-" + width + ".png", shots).pathname,
          animations: "disabled",
        });
    }
    update("before");
    await serveWorkspace(page, responses, secure);
    const card = page.locator('[data-card="delivery:' + id + '"]');
    const pane = page.locator(".pane-sub");
    const row = page.locator(".thread-row", { hasText: "検索結果の配色を調整" });
    await page.goto(workspace);
    await expect(page.locator(".pane-main").getByText(/が「確認待ち」になりました/)).toBeVisible();
    await expect(card).toHaveCount(0);
    await expect(page.locator(".quick-list")).toHaveCount(0);
    await capture("before");
    await page.goto(workspace + "/decisions");
    await expect(page.getByText("すべて判断済み")).toBeVisible();
    await page.goto(workspace + "/t/" + id);
    await expect(pane.getByText("調整役の確認待ち", { exact: true })).toBeVisible();
    // Until the coordinator checks the plan, nothing waits on the person; early approval stays
    // reachable from the guide.
    await expect(pane.locator(".guide-box[data-quiet]")).toContainText("操作は不要です");
    await expect(pane.locator(".guide-box[data-quiet]")).toContainText("確認を待たずに承認する");
    if (width === 1440) await expect(row).not.toHaveClass(/needs-you/);
    await pane.getByRole("tab", { name: "採否・終了" }).click();
    await expect(pane.getByRole("button", { name: "納品案を確認", exact: true })).toBeEnabled();
    update("after");
    await page.goto(workspace);
    await expect(page.locator(".pane-main")).toBeAttached();
    await page.reload();
    if (width === 390) await page.locator(".ws-tab-coord").click();
    await expect(card).toBeVisible();
    await expect(card).toContainText(checks);
    if (width === 1440) await expect(row).toHaveClass(/needs-you/);
    await expect(card).toContainText("f12a0d39");
    await card.getByRole("button", { name: "納品案を確認", exact: true }).scrollIntoViewIfNeeded();
    await capture("after");
    const openThread = card.getByRole("button", { name: "スレッドを開く" });
    await expect(openThread).toHaveText(id);
    await expect(openThread).toHaveAccessibleDescription(id);
    await openThread.click();
    await expect(pane.getByRole("separator").filter({ hasText: "調整役確認済み" })).toContainText(
      checks,
    );
    await capture("log");
    await page.goto(workspace + "/decisions");
    await expect(page.locator(".decision-list")).toContainText(checks);
    update("changed");
    await page.reload();
    // The approval keeps its place, says why it cannot be given now, and leaves the count.
    const recheck =
      "作業枝が更新されたため、調整役が確認中です。調整役の確認が終わると、承認できるかが決まります";
    const list = page.locator(".decision-list");
    await expect(list).toContainText("確認待ち");
    await expect(list.getByRole("status").filter({ hasText: recheck })).toBeVisible();
    await expect(list.getByRole("button", { name: "納品案を確認", exact: true })).toBeDisabled();
    await expect(page.locator(".decision-total")).toContainText("未判断 0 件");
    await expect(page.locator(".decision-total")).toContainText("調整役の確認待ち 1 件");
    await page.goto(workspace);
    await expect(page.locator(".pane-main").getByText(/が「確認待ち」になりました/)).toBeVisible();
    if (width === 390) await page.locator(".ws-tab-coord").click();
    await expect(card).toContainText(recheck);
    await expect(card.getByRole("button", { name: "納品案を確認", exact: true })).toBeDisabled();
  });
