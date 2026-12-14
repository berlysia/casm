import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Event, ThreadView } from "../../src/project/types.ts";
import {
  at,
  base,
  event,
  origin,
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
});

const history = (id: string): Event[] =>
  Array.from({ length: 40 }, (_, i) =>
    event(1 + i * 2, i % 2 ? (id === "coord" ? "reply" : "post") : "message", {
      thread: id,
      origin: i % 2 ? "agent" : "human",
      text: `項目 ${i + 1} の確認が終わりました。\n\n表示したまま次の操作に進めます。`,
    }),
  );

const coord = thread("coord", "調整役", "idle");
// Each thread adds a "created" row, with visually hidden text, to the coordinator's history.
const workers = Array.from({ length: 30 }, (_, i): ThreadView => ({
  ...thread(`t-${String(i + 1).padStart(8, "0")}`, `画面の調整 ${i + 1}`, "idle"),
  createdSeq: 2 + i * 2,
}));
const worker = workers[0]!;
worker.branch = "casm/layout";
const diff = {
  branch: worker.branch,
  files: "layout.css | 120 +",
  truncated: false,
  patch: [
    "diff --git a/layout.css b/layout.css",
    "--- a/layout.css",
    "+++ b/layout.css",
    "@@ -0,0 +1,120 @@",
    ...Array.from({ length: 120 }, (_, i) => `+.item-${i} { display: block; }`),
    "",
  ].join("\n"),
};
const service = { running: true, generation: "A", gitHead: null, updateAvailable: false };

async function serve(page: Page) {
  await serveWorkspace(page, {
    "/api/projects": Array.from({ length: 40 }, (_, i) => ({
      name: i ? `${project}-${i}` : project,
      cards: 0,
      threads: workers.length,
      open: 0,
      outstanding: [],
    })),
    "/api/projects/manage": { active: [], archived: [], repos: [], proposals: [] },
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/inbox"]: {
      hub: service,
      threads: [coord, ...workers],
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/diagnostics"]: null,
    [base + "/decisions/summary"]: { counts: { total: 0, ask: 0, stop: 0, delivery: 0 } },
    [base + "/memory"]: { topics: [{ topic: "layout", description: "配置", at }] },
    [base + "/files"]: { files: [] },
    [base + "/threads/coord"]: response(coord, history("coord")),
    [base + "/threads/" + worker.thread]: {
      ...response(worker, history(worker.thread)),
      diff,
    },
  });
}

// Headless browsers do not draw scrollbars, so measure what would make them appear.
async function expectNoPageScroll(page: Page, state: string) {
  const metrics = await page.evaluate(() => {
    const root = document.documentElement;
    window.scrollTo(10_000, 10_000);
    const scrolled = [window.scrollX, window.scrollY];
    window.scrollTo(0, 0);
    return {
      scrolled,
      excess: [root.scrollWidth - window.innerWidth, root.scrollHeight - window.innerHeight],
    };
  });
  expect(metrics.scrolled, state).toEqual([0, 0]);
  expect(Math.max(...metrics.excess), state).toBeLessThanOrEqual(0);
}

const distanceFromEnd = (scroll: Locator) =>
  scroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);

async function expectPaneScroll(scroll: Locator) {
  await expect.poll(() => distanceFromEnd(scroll)).toBeLessThanOrEqual(1);
  expect(await scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  const latest = scroll.locator("xpath=..").getByRole("button", { name: "最新へ" });
  // A pane that has just appeared restores its position in the next frame and ignores scrolling
  // until then. Let that finish, then check that the new position holds.
  const top = await scroll.evaluate(async (el) => {
    const frames = async () => {
      for (let i = 0; i < 2; i++) await new Promise((done) => requestAnimationFrame(done));
    };
    await frames();
    el.scrollTop = 0;
    await frames();
    return el.scrollTop;
  });
  expect(top).toBeLessThanOrEqual(1);
  await expect(latest).toBeVisible();
  await latest.click();
  await expect.poll(() => distanceFromEnd(scroll)).toBeLessThanOrEqual(1);
  await expect(latest).toBeHidden();
}

for (const [width, height] of [
  [1440, 900],
  [900, 900],
  [390, 844],
] as const) {
  test(`only the panes scroll in the workspace at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await serve(page);
    await page.goto(workspace + "/t/" + worker.thread);
    const main = page.locator(".pane-main");
    const list = page.locator(".pane-list");
    const sub = page.locator(".pane-sub");
    const tabs = page.getByRole("tablist", { name: "表示する欄" });
    const capture = async (name: string) => {
      if (process.env.CASM_CAPTURE_OVERFLOW_SHOTS)
        await page.screenshot({ path: new URL(`${name}-${width}.png`, shots).pathname });
    };

    await expect(sub.locator(".msg-bubble").last()).toBeVisible();
    await expectNoPageScroll(page, "スレッドの会話");
    await expectPaneScroll(sub.locator(".chat-scroll"));
    await capture("page-overflow-thread");

    if (width === 390) await tabs.getByRole("tab", { name: /調整役/ }).click();
    await expect(main.locator(".thread-start").last()).toBeVisible();
    await expectNoPageScroll(page, "調整役との会話");
    await expectPaneScroll(main.locator(".chat-scroll"));
    if (width === 390) await capture("page-overflow-coordinator");

    if (width < 1100) await tabs.getByRole("tab", { name: /スレッド一覧/ }).click();
    await expect(list.locator(".thread-row").first()).toBeVisible();
    await expectNoPageScroll(page, "スレッド一覧");

    if (width < 1100) await tabs.getByRole("tab", { name: /画面の調整/ }).click();
    await sub.getByRole("tab", { name: "差分" }).click();
    await expect(sub.locator(".d2h-file-diff").first()).toBeVisible();
    await expectNoPageScroll(page, "差分");
  });

  test(`the project list still scrolls as a page at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await serve(page);
    // Leaving a workspace must give the page its own scrolling back.
    await page.goto(workspace);
    await expect(page.locator(".workspace")).toBeVisible();
    await page.goto(origin + "/#/");
    const last = page.getByRole("link", { name: `${project}-39`, exact: true });
    await expect(last).toBeAttached();
    await expect(last).not.toBeInViewport();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect(last).toBeInViewport();
  });
}
