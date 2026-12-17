// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
// A post's number in a message leads to that post, in this conversation or another one, and the
// way back returns to the exact place the link was pressed.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { eventPage, postPlace } from "../../src/project/web/history.ts";
import {
  base,
  event,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

const views = [
  thread("coord", "調整役", "idle"),
  thread("t-00000001", "表示の確認", "idle"),
  thread("t-00000002", "配色の相談", "idle"),
];

async function open(page: Page, width: number, path = "") {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width, height: 844 });
  // Seqs 10001–10300, 11001–11300 and 12001–12300, then one later post with the links in each.
  const logs = views.map((view, index) =>
    Array.from({ length: 300 }, (_, i) =>
      event(10_000 + index * 1000 + i + 1, i % 2 ? "post" : "message", {
        thread: view.thread,
        origin: i % 2 ? "agent" : "human",
        text: `確認項目 ${i + 1}　${i % 2 ? "表示と操作を確認しました。" : "小さい画面で確認してください。"}`,
      }),
    ),
  );
  logs[0]![9] = event(10_010, "delivered", { seqs: [10_009] });
  logs[0]!.push(
    event(19_000, "reply", {
      text:
        "近くは #10120、別の会話は #11050 です。なくなった番号は #15000、内部の記録は #10010 です。\n\n" +
        "PR #10121、`#10122`、#333、#99999 はリンクにしません。",
    }),
  );
  logs[1]!.push(
    event(18_000, "post", { thread: "t-00000001", text: "配色は #12050、依頼は #10200 です。" }),
  );
  const all = logs.flat().toSorted((a, b) => a.seq - b.seq);
  const system = { running: true, generation: "A", gitHead: null, updateAvailable: false };
  await serveWorkspace(page, {
    [base + "/inbox"]: {
      hub: { running: true },
      threads: views,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/diagnostics"]: null,
    [base + "/decisions/summary"]: {
      counts: { total: 0, ask: 0, delivery: 0, stop: 0 },
      cursor: 1,
    },
    [base + "/memory"]: { topics: [] },
    [base + "/files"]: { files: [] },
    "/api/system": { staticHash, web: system, hub: system },
  });
  await page.route(/\/threads\/(coord|t-\w+)(\/events)?\?/, (route) => {
    const url = new URL(route.request().url());
    const index = views.findIndex((view) => url.pathname.split("/").includes(view.thread));
    const result = eventPage(logs[index]!, url.searchParams);
    return route.fulfill({
      json: url.pathname.endsWith("/events")
        ? result
        : { ...response(views[index]!, result.events), ...result },
    });
  });
  await page.route(/\/posts\/\d+$/, (route) => {
    const place = postPlace(all, Number(route.request().url().split("/").at(-1)));
    return place
      ? route.fulfill({ json: place })
      : route.fulfill({ status: 404, json: { error: "not found" } });
  });
  await page.goto(workspace + path);
  return errors;
}

const offset = (row: Locator) =>
  row.evaluate(
    (el) =>
      el.getBoundingClientRect().top - el.closest(".chat-scroll")!.getBoundingClientRect().top,
  );
// Scroll offsets round to device pixels, so a place kept can differ by a fraction.
const expectAt = (target: Locator, y: number) =>
  expect.poll(async () => Math.abs((await offset(target)) - y)).toBeLessThanOrEqual(1);
const row = (pane: Locator, seq: number) => pane.locator(`[data-seq="${seq}"]`);
const link = (pane: Locator, seq: number) =>
  pane.getByRole("button", { name: new RegExp(`^#${seq}`) });
const backIn = (pane: Locator) => pane.getByRole("button", { name: /元の位置へ戻る/ });

for (const width of [1440, 390]) {
  test(`a number leads to a post of the same conversation and back at ${width}px`, async ({
    page,
  }) => {
    const errors = await open(page, width);
    const main = page.locator(".pane-main");
    const source = row(main, 19_000);
    await expect(source).toBeInViewport();
    // The numbers that name no post stay text.
    await expect(source.locator(".id-link")).toHaveText(["#10120", "#11050", "#15000", "#10010"]);
    await expect(backIn(main)).toHaveCount(0);
    const y = await offset(source);
    await link(source, 10_120).click();
    await expect(row(main, 10_120)).toBeInViewport();
    await expect(row(main, 10_120)).toHaveClass(/quote-highlight/);
    await expect(source).not.toBeInViewport();
    const back = backIn(main);
    const latest = main.getByRole("button", { name: "最新へ" });
    await expect(back).toBeInViewport();
    await expect(latest).toBeInViewport();
    const [left, right] = [(await back.boundingBox())!, (await latest.boundingBox())!];
    expect(left.x + left.width).toBeLessThan(right.x);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
    ).toBeLessThanOrEqual(0);
    await back.click();
    await expect(source).toBeInViewport();
    await expectAt(source, y);
    await expect(back).toHaveCount(0);
    // Back at the end, the conversation follows new posts again.
    await expect(latest).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test(`a number opens another conversation, and each step leads back at ${width}px`, async ({
    page,
  }) => {
    const errors = await open(page, width);
    const main = page.locator(".pane-main");
    const sub = page.locator(".pane-sub");
    const source = row(main, 19_000);
    await expect(source).toBeInViewport();
    const y = await offset(source);
    await link(source, 11_050).click();
    await expect(sub.getByRole("heading", { name: "表示の確認" })).toBeVisible();
    await expect(row(sub, 11_050)).toBeInViewport();
    await expect(backIn(sub)).toBeInViewport();
    await expect(backIn(main)).toHaveCount(0);

    await sub.getByRole("button", { name: "最新へ" }).click();
    const second = row(sub, 18_000);
    await expect(second).toBeInViewport();
    // At the end, the last post stands clear of the way back.
    await expect
      .poll(async () => {
        const [post, button] = [await second.boundingBox(), await backIn(sub).boundingBox()];
        return button!.y - (post!.y + post!.height);
      })
      .toBeGreaterThanOrEqual(0);
    const secondY = await offset(second);
    await link(second, 12_050).click();
    await expect(sub.getByRole("heading", { name: "配色の相談" })).toBeVisible();
    await expect(row(sub, 12_050)).toBeInViewport();

    await backIn(sub).click();
    await expect(sub.getByRole("heading", { name: "表示の確認" })).toBeVisible();
    await expectAt(second, secondY);
    await backIn(sub).click();
    await expect(source).toBeInViewport();
    await expectAt(source, y);
    // No thread was open before the first link, so none is now.
    await expect(page).not.toHaveURL(/\/t\//);
    await expect(backIn(page.locator(".workspace"))).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test("a thread's number leads to the coordinator and back to the thread", async ({ page }) => {
  const errors = await open(page, 390, "/t/t-00000001");
  const main = page.locator(".pane-main");
  const sub = page.locator(".pane-sub");
  const source = row(sub, 18_000);
  await expect(source).toBeInViewport();
  const y = await offset(source);
  await link(source, 10_200).click();
  await expect(main).toBeVisible();
  await expect(row(main, 10_200)).toBeInViewport();
  await backIn(main).click();
  await expect(sub).toBeVisible();
  await expectAt(source, y);
  expect(errors).toEqual([]);
});

test("a number without a post to show says why and stays in place", async ({ page }) => {
  const errors = await open(page, 390);
  const main = page.locator(".pane-main");
  const source = row(main, 19_000);
  await expect(source).toBeInViewport();
  const y = await offset(source);
  await link(source, 15_000).click();
  const status = page.locator("#status");
  await expect(status).toContainText("投稿 #15000 は見つかりませんでした");
  await page.locator("#status-close").click();
  await link(source, 10_010).click();
  await expect(status).toContainText("#10010 は詳細ログだけに出る記録です");
  await expectAt(source, y);
  await expect(backIn(main)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("the way back can be dismissed", async ({ page }) => {
  await open(page, 390);
  const main = page.locator(".pane-main");
  await link(row(main, 19_000), 10_120).click();
  await expect(backIn(main)).toBeVisible();
  await main.getByRole("button", { name: "戻る先を消す" }).click();
  await expect(backIn(main)).toHaveCount(0);
  await expect(row(main, 10_120)).toBeInViewport();
});
