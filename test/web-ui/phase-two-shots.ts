// Run after build:web. Firefox uses the built application and the Hub's diagnostic read model.
import { expect, firefox } from "@playwright/test";
import { firefoxJapanese, japanesePages } from "./japanese-locale.ts";
import { mkdir } from "node:fs/promises";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import { cardsOf } from "../../src/project/derive.ts";
import type { ProjectConfig } from "../../src/project/store.ts";
import type { DiagnosticsResponse } from "../../src/project/web/types.ts";
import {
  at,
  base,
  event,
  project,
  response,
  serveWorkspace,
  shots,
  staticHash,
  thread,
  origin,
} from "./shot-fixture.ts";

const secureOrigin = origin.replace("http:", "https:");
const workspace = secureOrigin + "/#/p/" + project;
const config: ProjectConfig = {
  schemaVersion: 1,
  name: project,
  createdAt: at,
  repo: "/work/ui",
  coordinator: "codex",
  agents: ["codex"],
  autonomy: { coordinatorTurns: 4, threadSendsPerDay: 10 },
};
const coord = thread("coord", "調整役", "working");
const design = thread("t-0000000a", "配達履歴の表示", "working");
const list = thread("t-0000000b", "一覧に配達履歴を反映", "waiting");
const verify = thread("t-0000000c", "配色のコントラスト確認", "review_ready");
const rows = [coord, design, list, verify];
list.after = [design.thread];
const hub: DiagnosticsResponse["hub"] = {
  ssh: null,
  running: true,
  activeCount: 1,
  maxConcurrent: 3,
  activeWorkers: [],
};
const events = [
  event(1, "message", { origin: "human", text: "配達状況を一覧で確認できるようにしてください。" }),
  event(2, "delivered", { origin: "hub", seqs: [1], turn: 1, casmId: "coord" }),
  event(3, "reply", { text: "配達履歴の表示と、一覧への反映を順に進めます。" }),
  event(4, "message", {
    origin: "human",
    text: "確認結果が届いたら、こちらにも知らせてください。",
  }),
  event(5, "report", { origin: "hub", about: verify.thread, state: "review_ready" }),
  event(6, "verify.started", {
    origin: "hub",
    about: verify.thread,
    commit: "abc",
    command: "pnpm test",
  }),
  event(7, "post", { thread: design.thread, text: "配達時刻の表示を調整しています。" }),
];
coord.undelivered = [events[3]!, events[4]!];
const web = { running: true, generation: "A", gitHead: null, updateAvailable: false };
const system = { staticHash, web, hub: web };
const responses: Record<string, unknown> = { "/api/system": system };
function sync() {
  responses[base + "/inbox"] = {
    hub: { running: hub.running },
    threads: rows,
    replies: [],
    coordinator: { agent: "codex", model: null, effort: null },
    ...(config.archivedAt && { archived: { projectId: "sample", revision: 3 } }),
  };
  responses[base + "/diagnostics"] = diagnoseProject(config, events, rows, hub);
  for (const view of rows)
    responses[base + "/threads/" + view.thread] = response(
      view,
      events.filter((e) => e.thread === view.thread),
    );
}
const browser = japanesePages(
  await firefox.launch({
    ...firefoxJapanese,
    ...(process.env.FIREFOX_BIN && { executablePath: process.env.FIREFOX_BIN }),
  }),
);
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    timezoneId: "Asia/Tokyo",
    colorScheme: "light",
  });
  const errors: string[] = [];
  page.setDefaultTimeout(8_000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.exposeFunction("reportCasmCspViolation", (text: string) => errors.push(text));
  await page.addInitScript(() => {
    document.addEventListener(
      "securitypolicyviolation",
      (e) => void window.reportCasmCspViolation(e.effectiveDirective),
    );
    // Keep the project stream open without a listening socket, and inject server 'changed' events.
    const Native = EventSource;
    window.EventSource = class extends Native {
      constructor(url: string | URL) {
        super(url);
        if (!String(url).endsWith("/events") || String(url) === "/api/events") return;
        this.close();
        setTimeout(() => this.dispatchEvent(new Event("open")));
        window.addEventListener("fixture-change", () => this.dispatchEvent(new Event("changed")));
      }
    };
  });
  sync();
  await serveWorkspace(page, responses, secureOrigin);
  await page.route("**/live", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: 'retry: 600000\n\nevent: live\ndata: {"running":true,"steps":[],"text":""}\n\n',
    }),
  );
  let next = 40;
  const sent: { text: string; interrupt?: boolean }[] = [];
  await page.route(/\/(say|send)$/, async (route) => {
    const body = route.request().postDataJSON();
    const target = route.request().url().endsWith("/say") ? coord : design;
    const input = event(next++, "message", { origin: "human", thread: target.thread, ...body });
    sent.push(body);
    events.push(input);
    target.undelivered.push(input);
    sync();
    await route.fulfill({ json: { seq: input.seq } });
  });
  const main = page.locator(".pane-main");
  const sub = page.locator(".pane-sub");
  const banner = main.getByRole("region", { name: "状態と届け待ち" });
  const side = sub.getByRole("region", { name: "状態と届け待ち" });
  const draft = main.getByRole("textbox");
  const changed = async () => {
    sync();
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-change")));
  };
  const capture = async (name: string) => {
    await expect(page.locator("style,[style]")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
      (await page.viewportSize())!.width,
    );
    expect(errors).toEqual([]);
    await page.screenshot({
      animations: "disabled",
      caret: "initial",
      path: new URL("phase2-" + name + ".png", shots).pathname,
    });
  };
  await mkdir(shots, { recursive: true });
  await page.goto(workspace + "/t/" + design.thread);
  await expect(banner).toContainText("スレッド報告 1");
  await expect(main.locator(".delivery-receipt")).toContainText("配達済み 10:42");
  await expect(main.getByRole("note")).toHaveText("届け待ち（作業中）");
  await capture("working-undelivered");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("tab", { name: "調整役" }).click();
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await banner.scrollIntoViewIfNeeded();
  await capture("dark-mobile");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await draft.fill("編集中の依頼");
  await banner.getByRole("button", { name: "割り込んで今すぐ届ける" }).click();
  await expect.poll(() => sent.at(-1)?.interrupt).toBe(true);
  await expect(draft).toHaveValue("編集中の依頼");
  await expect(page.locator("#status")).toContainText("記録しました（調整役へ配達待ち）");

  coord.state = "paused";
  coord.undelivered = [events[4]!];
  design.state = "blocked";
  const question = event(60, "ask", {
    thread: design.thread,
    question: "配達時刻はどの形式で表示しますか？",
    options: [
      { label: "時・分", consequence: "一覧で時刻を短く表示します。" },
      { label: "日付と時刻", consequence: "日付を含めて表示します。" },
    ],
    recommended: 0,
  });
  events.push(question);
  design.cards = [...cardsOf(events).values()];
  await changed();
  await expect(banner).toHaveAttribute("data-attention", "human");
  await expect(side).toContainText("カードの回答を待っています");
  await banner.getByRole("button", { name: "自由に入力して再開" }).click();
  await expect(draft).toBeFocused();
  await draft.fill("");
  await page.locator("#status-close").click();
  await capture("action-needed");
  await side.getByRole("button", { name: "質問に回答する" }).click();
  await expect(page.locator(".is-flash").first()).toHaveAttribute("data-card", "c-60");
  await banner.getByRole("button", { name: "「続けてください」を送って再開" }).click();
  await expect.poll(() => sent.at(-1)?.text).toBe("続けてください");
  expect(sent.at(-1)?.interrupt).toBeUndefined();

  coord.state = "idle";
  design.state = "working";
  design.cards = [];
  hub.maxConcurrent = hub.activeCount = 2;
  hub.activeWorkers = [
    { project, thread: design.thread, title: design.title, agent: "codex", casmId: "one" },
    {
      project: "release-notes",
      thread: "t-0000000d",
      title: "変更履歴の更新",
      agent: "claude",
      casmId: "two",
    },
  ];
  events.push(event(61, "thread.requested", { title: "モバイル表示の確認", agent: "codex" }));
  await changed();
  await page
    .locator(".pane-list")
    .getByRole("link", { name: /一覧に配達履歴を反映/ })
    .click();
  await expect(banner).toContainText("使用中の実行枠 2 / 2");
  await expect(banner).toContainText("モバイル表示の確認");
  await expect(side.getByRole("button", { name: /配達履歴の表示/ })).toBeVisible();
  await expect(page.locator(".pane-list")).toContainText("検査中");
  await page.locator("#status-close").click();
  await capture("concurrency-waiting");
  design.state = "blocked";
  design.cards = [...cardsOf(events).values()];
  await changed();
  await expect(side).toHaveAttribute("data-attention", "human");
  await side.getByRole("button", { name: /配達履歴の表示/ }).click();
  await expect(sub.getByRole("heading", { name: design.title })).toBeVisible();

  hub.running = false;
  await changed();
  await expect(banner).toContainText("Hub 起動待ち");
  await banner.getByRole("button", { name: /コマンドをコピー/ }).click();
  await expect(banner.getByText("コピー済", { exact: true })).toBeVisible();
  // The stopped-Hub poll must recover the diagnostics even without a changed event.
  hub.running = true;
  sync();
  await expect(banner).toContainText("使用中の実行枠", { timeout: 12_000 });
  // A request's approval button must select its own card even with another open question.
  events.push(
    event(70, "thread.requested", { title: "資料の確認", agent: "codex", tainted: true }),
    event(71, "ask", {
      origin: "hub",
      about: 70,
      question: "資料確認を手配しますか？",
      options: question.options,
    }),
  );
  coord.cards = [...cardsOf(events).values()].filter((c) => c.thread === "coord");
  await changed();
  await banner.getByRole("button", { name: "承認カードを開く" }).click();
  await expect(main.locator('[data-card="c-71"]')).toHaveClass(/is-flash/);

  design.cards = [];
  design.state = "paused";
  await changed();
  const threadDraft = sub.getByRole("textbox");
  await threadDraft.fill("スレッドの下書き");
  const threadSend = page.waitForRequest("**/threads/" + design.thread + "/send");
  await side.getByRole("button", { name: "「続けてください」を送って再開" }).click();
  expect((await threadSend).postDataJSON()).toEqual({ text: "続けてください" });
  await expect(threadDraft).toHaveValue("スレッドの下書き");

  design.state = "failed";
  design.reason = "確認コマンドが終了しました";
  await changed();
  await side.getByRole("button", { name: "調整役にやり直しを頼む" }).click();
  await expect(draft).toBeFocused();
  await side.getByRole("button", { name: "「採否・終了」を開く" }).click();
  await expect(sub.getByRole("tab", { name: "採否・終了", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await sub.getByRole("tab", { name: "会話", exact: true }).click();

  coord.cards = [];
  coord.undelivered = [];
  coord.state = "working";
  await changed();
  await main.locator(".working").getByRole("button", { name: "割り込む" }).click();
  await expect(draft).toBeFocused();
  await draft.fill("先に配達を確認してください");
  const interrupt = page.waitForRequest("**/say");
  await draft.press("Control+Enter");
  expect((await interrupt).postDataJSON()).toEqual({
    text: "先に配達を確認してください",
    interrupt: true,
  });

  coord.undelivered = [];
  coord.state = "failed";
  await changed();
  await expect(
    banner.getByText("casm coordinator renew " + project, { exact: true }),
  ).toBeVisible();
  coord.state = "idle";
  coord.casmId = null;
  await changed();
  await banner.getByRole("button", { name: "最初の依頼を入力" }).click();
  await expect(draft).toBeFocused();
  config.archivedAt = at;
  await changed();
  await expect(draft).toBeDisabled();
  await page.route("**/unarchive-challenge", (route) =>
    route.fulfill({ json: { allowCredentials: [] } }),
  );
  const restore = page.waitForRequest("**/unarchive-challenge");
  await banner.getByRole("button", { name: "復元", exact: true }).click();
  expect((await restore).postDataJSON()).toEqual({ projectId: "sample", revision: 3 });
  delete config.archivedAt;
  coord.undelivered = [events[3]!];
  design.state = "blocked";
  design.cards = [...cardsOf(events).values()].filter((c) => c.thread === design.thread);
  sync();
  await page.route("**/diagnostics", (route) =>
    route.fulfill({ status: 404, json: { error: "missing" } }),
  );
  await page.reload();
  await expect(side.getByRole("button", { name: "質問に回答する" })).toBeVisible();
  await expect(banner).toContainText("あなたの発言");
  expect(errors).toEqual([]);
  console.log(
    "Firefox: four screenshots, delivery receipts, interrupt/resume, card/dependency navigation, SSE refresh, Hub polling, 404 fallback and CSP passed.",
  );
} finally {
  await browser.close();
}
