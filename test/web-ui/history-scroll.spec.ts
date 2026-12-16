// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
import { expect, test, type Locator, type Page } from "@playwright/test";
import { eventPage } from "../../src/project/web/history.ts";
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
  colorScheme: "light",
});
const secure = origin.replace("http:", "https:");
const views = [
  thread("coord", "調整役", "idle"),
  thread("t-00000001", "表示の確認", "idle"),
  thread("t-00000002", "配色の相談", "idle"),
];

async function fixture(page: Page) {
  const logs = views.map((view, index) =>
    Array.from({ length: 300 }, (_, i) =>
      event(index * 1000 + i + 1, i % 2 ? "post" : "message", {
        thread: view.thread,
        origin: i % 2 ? "agent" : "human",
        text: `確認項目 ${i + 1}　${i % 2 ? "モバイルで表示と操作を確認しました。" : "小さい画面で確認してください。"}`,
      }),
    ),
  );
  const system = { running: true, generation: "A", gitHead: null, updateAvailable: false };
  await serveWorkspace(
    page,
    {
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
    },
    secure,
  );
  const reads: string[] = [];
  await page.route(/\/threads\/(coord|t-\w+)(\/events)?\?/, async (route) => {
    const url = new URL(route.request().url());
    const index = views.findIndex((view) => url.pathname.split("/").includes(view.thread));
    const result = eventPage(logs[index]!, url.searchParams);
    const replySources = Object.fromEntries(
      result.events.flatMap((e) => {
        const source =
          typeof e.replyTo === "number" && logs[index]!.find((other) => other.seq === e.replyTo);
        return source ? [[source.seq, { thread: source.thread, label: source.text }]] : [];
      }),
    );
    reads.push(url.search);
    await route.fulfill({
      json: url.pathname.endsWith("/events")
        ? result
        : { ...response(views[index]!, result.events), ...result, replySources },
    });
  });
  await page.addInitScript(() => {
    const Native = window.EventSource;
    window.EventSource = class extends Native {
      constructor(url: string | URL) {
        super(url);
        if (!String(url).startsWith("/api/p/")) return;
        this.close();
        window.addEventListener("fixture-change", () => this.dispatchEvent(new Event("changed")));
      }
    };
  });
  return { reads, logs };
}

const end = (scroll: Locator) =>
  scroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
const top = (scroll: Locator) => scroll.evaluate((el) => el.scrollTop);
async function scrollToHistory(scroll: Locator) {
  await expect(scroll).toBeVisible();
  // Like keyboard scrolling, focus the pane first so ChatScroll cancels
  // any pending restoration before we move away from the latest message.
  await scroll.focus();
  await scroll.evaluate((el) => {
    el.scrollTop = 10;
  });
}
const offset = (row: Locator) =>
  row.evaluate(
    (el) =>
      el.getBoundingClientRect().top - el.closest(".chat-scroll")!.getBoundingClientRect().top,
  );

for (const width of [360, 390, 900]) {
  test(`retains paged conversations through pane, section and thread changes at ${width}px`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: 844 });
    const { reads, logs } = await fixture(page);
    await page.goto(secure + "/#/p/" + project);
    const main = page.locator(".pane-main .chat-scroll");
    const sub = page.locator(".pane-sub");
    const scroll = sub.locator(".chat-scroll");
    const tabs = page.getByRole("tablist", { name: "表示する欄" });
    const select = async (name: string) => {
      await tabs.getByRole("tab", { name: /スレッド一覧/ }).click();
      await page.getByRole("link", { name: new RegExp(name) }).click();
    };
    await expect(main.locator("[data-row]")).toHaveCount(50);
    await expect(main.locator('[data-seq="300"]')).toBeInViewport();
    await expect.poll(() => end(main)).toBeLessThanOrEqual(1);
    await select("表示の確認");
    await expect(scroll.locator("[data-row]")).toHaveCount(50);
    await expect.poll(() => end(scroll)).toBeLessThanOrEqual(1);
    expect(reads).toContain("?limit=50");
    await scrollToHistory(scroll);
    const jump = sub.getByRole("button", { name: "最新へ" });
    await expect(jump).toBeVisible();
    const anchor = scroll.locator('[data-seq="1251"]');
    const y = await offset(anchor);
    await tabs.getByRole("tab", { name: width < 760 ? /調整役/ : /スレッド一覧/ }).click();
    await expect.poll(() => end(main)).toBeLessThanOrEqual(1);
    await tabs.getByRole("tab", { name: /表示の確認/ }).click();
    await expect.poll(() => offset(anchor)).toBeCloseTo(y, 0);
    await expect(scroll.getByText("古いログを読み込む")).toBeInViewport();
    if (width === 390 && process.env.CASM_CAPTURE_WEB_SHOTS)
      await page.screenshot({ path: new URL("history-restored.png", shots).pathname });
    await scroll.getByRole("button", { name: "古いログを読み込む" }).click();
    await expect(scroll.locator("[data-row]")).toHaveCount(100);
    await expect.poll(() => offset(anchor)).toBeCloseTo(y, 0);
    const reading = await top(scroll);
    expect(reading).toBeGreaterThan(100);
    await sub.getByRole("tab", { name: "差分" }).click();
    await sub.getByRole("tab", { name: "会話" }).click();
    await expect.poll(() => offset(anchor)).toBeCloseTo(y, 0);
    await select("配色の相談");
    await expect(scroll.locator('[data-seq="2300"]')).toBeInViewport();
    await select("表示の確認");
    await expect.poll(() => offset(anchor)).toBeCloseTo(y, 0);
    logs[1]!.push(event(1301, "post", { thread: views[1]!.thread, text: "新着の確認結果です。" }));
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-change")));
    await expect(scroll.getByText("新着の確認結果です。")).toBeAttached();
    await expect.poll(() => offset(anchor)).toBeCloseTo(y, 0);
    expect(reads).toContain("?afterSeq=1300");
    await jump.click();
    await expect.poll(() => end(scroll)).toBeLessThanOrEqual(1);
    await expect(jump).toBeHidden();
    await tabs.getByRole("tab", { name: /スレッド一覧/ }).click();
    logs[1]!.push(
      event(1302, "post", { thread: views[1]!.thread, text: "すべての項目を確認しました。" }),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-change")));
    await expect(scroll.getByText("すべての項目を確認しました。")).toBeAttached();
    await tabs.getByRole("tab", { name: /表示の確認/ }).click();
    await expect(scroll.getByText("すべての項目を確認しました。")).toBeInViewport();
    await expect.poll(() => end(scroll)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
    if (width === 390 && process.env.CASM_CAPTURE_WEB_SHOTS)
      await page.screenshot({ path: new URL("history-latest.png", shots).pathname });
    expect(errors).toEqual([]);
  });
}

test("a page of detail-only events still opens on the latest conversation message", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const { logs, reads } = await fixture(page);
  for (let i = 251; i <= 300; i++) logs[0]![i - 1] = event(i, "progress", { items: [] });
  await page.goto(secure + "/#/p/" + project);
  const main = page.locator(".pane-main");
  await expect(main.locator('[data-seq="250"]')).toBeInViewport();
  await expect(main.locator("[data-row]")).toHaveCount(50);
  expect(reads).toContain("?limit=50&beforeSeq=251");
  await main.getByLabel("詳細ログを表示").check();
  await expect(main.locator('[data-seq="300"]')).toBeInViewport();
});

test("follows a reply to a message outside the initial page", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { logs } = await fixture(page);
  logs[0]!.at(-1)!.replyTo = 120;
  await page.goto(secure + "/#/p/" + project);
  const main = page.locator(".pane-main");
  await expect(main.locator('[data-seq="120"]')).toHaveCount(0);
  await main.getByRole("button", { name: /返信元 #120/ }).click();
  await expect(main.locator('[data-seq="120"]')).toBeInViewport();
  await expect(main.getByRole("button", { name: "最新へ" })).toBeVisible();
});

test("an in-flight SSE refresh retains the older page opened while reading", async ({ page }) => {
  const { logs } = await fixture(page);
  await page.goto(secure + "/#/p/" + project);
  const main = page.locator(".pane-main");
  const scroll = main.locator(".chat-scroll");
  await expect(scroll.locator("[data-row]")).toHaveCount(50);
  await scrollToHistory(scroll);
  await expect(main.getByRole("button", { name: "最新へ" })).toBeVisible();
  const row = scroll.locator('[data-seq="251"]');
  const y = await offset(row);
  const held = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  await page.route(/\/coord\?afterSeq=300$/, async (route) => {
    started.resolve();
    await held.promise;
    await route.fallback();
  });
  logs[0]!.push(event(301, "reply", { text: "追加の返信" }));
  try {
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-change")));
    await started.promise;
    await main.getByRole("button", { name: "古いログを読み込む" }).click();
    await expect(scroll.locator("[data-row]")).toHaveCount(100);
  } finally {
    held.resolve();
  }
  await expect(scroll.locator("[data-row]")).toHaveCount(101);
  await expect.poll(() => offset(row)).toBeCloseTo(y, 0);
  await expect(scroll.locator('[data-seq="201"]')).toBeAttached();
});

test("CLI upgrade reloads a visible thread once and restores a row from older history", async ({
  page,
}) => {
  await fixture(page);
  const url = secure + "/#/p/" + project + "/t/t-00000001?seq=1280";
  const restart = Promise.withResolvers<void>();
  let streams = 0;
  let documents = 0;
  page.on("request", (request) => {
    if (request.resourceType() === "document") documents++;
  });
  await page.route("**/api/events", async (route) => {
    const first = ++streams === 1;
    if (!first) await restart.promise;
    const web = { generation: first ? "a" : "b", running: true, updateAvailable: false };
    const snapshot = { staticHash: first ? staticHash : "new", web, hub: web };
    await route.fulfill({
      contentType: "text/event-stream",
      body: `retry: ${first ? 50 : 600000}\n\nevent: system\ndata: ${JSON.stringify(snapshot)}\n\n`,
    });
  });
  await page.goto(url);
  const scroll = page.locator(".pane-sub .chat-scroll");
  await expect(scroll.locator("[data-row]")).toHaveCount(50);
  await expect(scroll.locator('[data-seq="1280"]')).toBeInViewport();
  await scrollToHistory(scroll);
  await scroll.getByRole("button", { name: "古いログを読み込む" }).click();
  await expect(scroll.locator("[data-row]")).toHaveCount(100);
  const row = scroll.locator('[data-seq="1220"]');
  await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(row).toBeInViewport();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await expect.poll(() => streams).toBe(2);
  expect(await page.evaluate(() => document.hidden)).toBe(false);
  const y = await offset(row);
  const loaded = page.waitForEvent("load");
  restart.resolve();
  await loaded;
  await expect(page).toHaveURL(url);
  await expect(row).toBeInViewport();
  await expect.poll(() => offset(row)).toBeCloseTo(y, 0);
  // Even if the server still serves the old HTML, do not reload again.
  await expect(page.locator(".static-update-label")).toHaveCount(1);
  await page.waitForTimeout(650);
  expect(documents).toBe(2);
  expect(streams).toBe(3);
});
