import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import type { ThreadView } from "../../src/project/types.ts";
import {
  base,
  event,
  project,
  response,
  serveWorkspace,
  staticHash,
  thread as mockThread,
  workspace,
} from "./shot-fixture.ts";

test.use({ baseURL: undefined });

const questions = mockThread("t-0000000a", "配色の相談", "idle");
const review = mockThread("t-0000000b", "配色の変更", "review_ready");
const coordinator = mockThread("coord", "調整役", "idle");

async function mockWorkspace(page: Page, workers: ThreadView[] = [questions, review]) {
  const service = { running: true, generation: "A", gitHead: null, updateAvailable: false };
  await serveWorkspace(page, {
    "/api/projects": [
      { name: project, cards: 0, threads: workers.length, open: 2, outstanding: [] },
    ],
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/inbox"]: {
      hub: service,
      threads: [coordinator, ...workers],
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/diagnostics"]: null,
    [base + "/decisions/summary"]: { counts: { total: 0, ask: 0, stop: 0, delivery: 0 } },
    [base + "/memory"]: { topics: [] },
    [base + "/files"]: { files: [] },
    [base + "/threads/" + questions.thread]: response(questions, [
      event(2, "reply", { thread: questions.thread, text: "見出しの色を検討しています。" }),
    ]),
    [base + "/threads/coord"]: response(coordinator, [
      event(1, "reply", {
        text:
          "長い出力の例\n\n```\n" +
          "x".repeat(400) +
          "\n```\n\n| 列 |\n|---|\n| " +
          "長いセル".repeat(80) +
          " |",
      }),
    ]),
  });
}

async function leftOf(left: Locator, right: Locator) {
  const [a, b] = await Promise.all([left.boundingBox(), right.boundingBox()]);
  expect(a!.x + a!.width).toBeLessThanOrEqual(b!.x);
}

for (const width of [1440, 900, 390]) {
  test(`workspace panes and tabs at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockWorkspace(page);
    await page.goto(workspace + "/t/" + questions.thread);
    const list = page.getByRole("region", { name: "スレッド一覧", includeHidden: true });
    const main = page.getByRole("region", { name: "調整役との会話", includeHidden: true });
    const thread = page.getByRole("region", { name: "スレッドの会話", includeHidden: true });
    const tabs = page.getByRole("tablist", { name: "表示する欄" });
    await expect(thread.getByRole("heading", { name: "配色の相談" })).toBeVisible();

    const checkViewport = async () => {
      const overflows = await page
        .locator(".ws-grid")
        .evaluate((grid) =>
          [grid, document.documentElement].some((el) => el.scrollWidth > el.clientWidth),
        );
      expect(overflows).toBe(false);
    };
    await checkViewport();

    if (width === 1440) {
      await expect(tabs).toBeHidden();
      await expect(list).toBeVisible();
      await expect(main).toBeVisible();
      await leftOf(list, main);
      await leftOf(main, thread);
      const openWidth = (await main.boundingBox())!.width;
      expect(openWidth).toBeGreaterThan(540);
      if (process.env.CASM_LAYOUT_SHOTS)
        await page.screenshot({ path: "shots/workspace-panes-1440.png" });
      const toggle = main.getByRole("button", { name: /スレッドを(折りたたむ|開く)/ });
      await toggle.press("Enter");
      await expect(toggle).toBeFocused();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(thread).toBeHidden();
      expect((await main.boundingBox())!.width).toBeGreaterThan(openWidth);
      await checkViewport();
      if (process.env.CASM_LAYOUT_SHOTS)
        await page.screenshot({ path: "shots/workspace-collapsed-1440.png" });
      await toggle.press("Space");
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(thread).toBeVisible();
      expect((await main.boundingBox())!.width).toBeCloseTo(openWidth);
      await toggle.click();
      await list.getByRole("link", { name: /配色の相談/ }).click();
      await expect(thread).toBeVisible();
      return;
    }

    const coordTab = tabs.getByRole("tab", { name: /調整役/ });
    const listTab = tabs.getByRole("tab", { name: /スレッド一覧/ });
    const threadTab = tabs.getByRole("tab", { name: /配色の相談/ });
    await expect(tabs).toBeVisible();
    await expect(list).toBeHidden();
    if (width === 900) {
      await expect(coordTab).toBeHidden();
      await expect(main).toBeVisible();
      await leftOf(main, thread);
      await main.getByRole("button", { name: "スレッドを折りたたむ" }).click();
      await expect(thread).toBeHidden();
      await checkViewport();
      await threadTab.click();
      await expect(thread).toBeVisible();
    } else {
      await expect(main).toBeHidden();
      await coordTab.click();
      await expect(main.getByRole("textbox")).toBeVisible();
      await expect(thread).toBeHidden();
      await expect(list).toBeHidden();
    }
    await listTab.click();
    await expect(list.getByRole("link", { name: /配色の相談/ })).toBeVisible();
    await expect(thread).toBeHidden();
    if (width === 900) await leftOf(main, list);
    else await expect(main).toBeHidden();

    await threadTab.click();
    await expect(thread.getByRole("textbox")).toBeVisible();
    await expect(list).toBeHidden();
    if (width === 390) {
      await expect(main).toBeHidden();
      await checkViewport();
      if (process.env.CASM_LAYOUT_SHOTS)
        await page.screenshot({ path: "shots/workspace-tabs-390.png" });
    }
  });
}

for (const width of [1440, 900]) {
  test(`coordinator replies stay inside the pane at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockWorkspace(page);
    await page.goto(workspace + "/t/" + questions.thread);
    const main = page.getByRole("region", { name: "調整役との会話", includeHidden: true });
    const bubble = main.locator(".msg-bubble").filter({ hasText: "長い出力の例" });
    await expect(bubble).toBeVisible();
    const [pane, box] = await Promise.all([main.boundingBox(), bubble.boundingBox()]);
    expect(box!.x + box!.width).toBeLessThanOrEqual(pane!.x + pane!.width);
    const pre = bubble.locator("pre");
    expect(await pre.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  });
}

test("a long backlog of undelivered threads stays one line above the coordinator", async ({
  page,
}) => {
  const backlog = Array.from({ length: 30 }, (_, i): ThreadView => ({
    ...mockThread(`t-backlog${i}`, "過去に採用した長い題のスレッド ".repeat(3) + i, "done"),
    delivery: {
      stage: "legacy",
      label: "未納品（要確認）",
      next: "過去の採用結果とデフォルトブランチへの取り込み・後始末を確認する",
      owner: "調整役",
      reason: "ローカル枝または worktree が残っています",
    },
  }));
  await mockWorkspace(page, backlog);
  await page.goto(workspace);
  const main = page.getByRole("region", { name: "調整役との会話", includeHidden: true });
  const notice = main.locator(".delivery-notice");
  await expect(notice.locator("summary")).toContainText("未納品 30 件");
  await expect(notice.getByRole("button", { name: /過去に採用した/ }).first()).toBeHidden();
  const scroll = await main.locator(".chat-scroll").boundingBox();
  expect(scroll!.height).toBeGreaterThan(300);
  await notice.locator("summary").click();
  await expect(notice.getByRole("button", { name: /過去に採用した/ }).first()).toBeVisible();
  expect((await main.locator(".chat-scroll").boundingBox())!.height).toBeGreaterThan(200);
});

test("thread focus preserves drafts, and both side panes resize independently", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1366, height: 850 });
  await mockWorkspace(page);
  await page.goto(workspace + "/t/" + questions.thread);
  const pane = page.locator(".pane-sub");
  const draft = pane.getByRole("textbox");
  await expect(draft).toBeVisible();
  expect((await pane.boundingBox())!.width).toBeGreaterThanOrEqual(380);
  const search = page.getByRole("searchbox", { name: "スレッドを検索" });
  await search.fill("配色の変更");
  await expect(page.locator(".thread-row")).toHaveCount(1);
  await search.clear();
  for (const name of ["スレッド一覧", "調整役"]) {
    const handle = page.getByRole("separator", { name: name + "の幅" });
    const start = (await handle.boundingBox())!;
    await page.mouse.move(start.x + start.width / 2, start.y + 20);
    await page.mouse.down();
    await page.mouse.move(start.x + 65, start.y + 20, { steps: 3 });
    await page.mouse.up();
    expect((await handle.boundingBox())!.x).toBeGreaterThan(start.x + 30);
    if (name === "調整役")
      expect((await page.locator(".pane-main").boundingBox())!.width).toBeGreaterThan(600);
    await handle.dblclick();
    expect((await handle.boundingBox())!.x).toBeCloseTo(start.x);
    await handle.press("ArrowRight");
    expect((await handle.boundingBox())!.x).toBeGreaterThan(start.x);
    await handle.press("Enter");
    expect((await handle.boundingBox())!.x).toBeCloseTo(start.x);
  }
  await draft.fill("下書き");
  await page.getByRole("button", { name: "スレッドを折りたたむ" }).click();
  await expect(pane).toBeHidden();
  await page.getByRole("button", { name: "スレッドを開く" }).click();
  await expect(draft).toBeVisible();
  await expect(draft).toHaveValue("下書き");
  await page.getByRole("button", { name: "スレッドを拡大" }).click();
  await expect(page.locator(".pane-main")).toBeHidden();
  await page.getByRole("button", { name: "元の幅に戻す" }).click();
  await expect(draft).toHaveValue("下書き");
});
