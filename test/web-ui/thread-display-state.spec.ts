import { expect, test, type Page } from "@playwright/test";
import { cardsOf } from "../../src/project/derive.ts";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import type { Event, ThreadView } from "../../src/project/types.ts";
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
  workspace,
} from "./shot-fixture.ts";

test.use({
  browserName: process.env.CASM_TEST_CHROMIUM ? "chromium" : "firefox",
  launchOptions:
    !process.env.CASM_TEST_CHROMIUM && process.env.FIREFOX_BIN
      ? { executablePath: process.env.FIREFOX_BIN }
      : {},
  colorScheme: "dark",
});

const rejection = "ask: question length 605 (1-300)";
// Each row is what the list, the detail header and the banner must all say.
const cases = {
  asking: { id: "t-0000000a", title: "配色の方針を相談", label: "回答待ち" },
  rejected: { id: "t-0000000b", title: "質問の形式が拒否された作業", label: "連絡待ち" },
  silent: { id: "t-0000000c", title: "配色を確認して画像を登録", label: "別スレッド待ち" },
  ready: { id: "t-0000000d", title: "スマホ幅とデスクトップ幅の撮影", label: "確認待ち" },
  answered: { id: "t-0000000e", title: "回答を受け取る前の作業", label: "再開待ち" },
  followUp: { id: "t-0000000f", title: "確認待ちに追加の依頼が届いた作業", label: "再開待ち" },
} as const;
type Name = keyof typeof cases;
const names = Object.keys(cases) as Name[];
const delivering = { id: "t-00000010", title: "承認済みで納品中の作業" };

async function fixture(page: Page, working = false) {
  const options = [
    { label: "青", consequence: "海の色を使う" },
    { label: "白", consequence: "白地にする" },
  ];
  const of = (name: Name) => ({ thread: cases[name].id, casmId: cases[name].id, turn: 1 });
  const events: Event[] = [
    event(1, "post", { text: "作業を進めています。" }),
    event(2, "ask", { ...of("asking"), question: "背景の色は？", options, recommended: 0 }),
    event(3, "ask", { ...of("answered"), question: "見出しの色は？", options, recommended: 0 }),
    event(4, "protocol.rejected", { ...of("rejected"), origin: "hub", reason: rejection }),
    ...names.map((name, i) =>
      event(5 + i, "turn.finished", { ...of(name), origin: "hub", status: "done" }),
    ),
    event(20, "card.answered", {
      thread: cases.answered.id,
      origin: "human",
      card: "c-3",
      option: 1,
      label: "青",
    }),
    event(21, "message", {
      thread: cases.followUp.id,
      origin: "human",
      text: "狭い画面も確認してください。",
    }),
    event(22, "delivery.approved", { thread: delivering.id, origin: "human" }),
    event(23, "message", { thread: delivering.id, origin: "human", text: "あとで見ます。" }),
    event(24, "report", {
      about: cases.silent.id,
      displayState: "thread_wait",
      casmId: cases.silent.id,
      origin: "hub",
      state: "blocked",
    }),
  ];
  if (working)
    events.push(event(25, "delivered", { ...of("answered"), origin: "hub", turn: 2, seqs: [20] }));
  const cards = [...cardsOf(events).values()];
  const worker = (
    { id, title }: { id: string; title: string },
    state: ThreadView["state"],
    undelivered: number[] = [],
  ): ThreadView => ({
    ...thread(id, title, state),
    cards: cards.filter((card) => card.thread === id),
    undelivered: events.filter((e) => undelivered.includes(e.seq)),
  });
  const threads = [
    thread("coord", "調整役", "idle"),
    worker(cases.asking, "blocked"),
    {
      ...worker(cases.rejected, "blocked"),
      turnRejection: rejection,
      reason: "配色の承認待ちです。",
      delivery: {
        stage: "work",
        label: "未納品（レビュー前）",
        next: "作業と検査を終える",
        owner: "スレッド",
        reason: null,
      },
    },
    {
      ...worker(cases.silent, "blocked"),
      receivedAnswer: true,
      reason: "撮影結果を待っています。",
      waitFor: cases.ready.id,
      waitTarget: {
        thread: cases.ready.id,
        title: cases.ready.title,
        state: "review_ready" as const,
        cycle: false,
      },
    },
    worker(cases.ready, "review_ready"),
    working
      ? { ...worker(cases.answered, "working"), receivedAnswer: true }
      : worker(cases.answered, "blocked", [20]),
    worker(cases.followUp, "review_ready", [21]),
    {
      ...worker(delivering, "review_ready", [23]),
      branch: "casm/delivering",
      delivery: {
        stage: "pr",
        label: "未納品（チェック待ち）",
        next: "必須チェックとレビューを確認する",
        owner: "hub",
        reason: null,
      },
    },
  ];
  const active = { project, agent: "codex" } as const;
  const diagnostics = diagnoseProject(
    {
      schemaVersion: 1,
      name: project,
      repo: "/work/demo",
      createdAt: at,
      coordinator: "codex",
      agents: ["codex"],
      autonomy: { coordinatorTurns: 4, threadSendsPerDay: 10 },
    },
    events,
    threads,
    {
      running: true,
      ssh: null,
      maxConcurrent: 1,
      activeCount: 2,
      slots: {
        work: { active: 1, limit: 1 },
        human: { active: 1, limit: 1 },
        coordinator: { active: 0, limit: 3 },
      },
      activeWorkers: [
        { ...active, thread: "t-1", title: "一覧の改修", casmId: "one", slot: "work" },
        { ...active, thread: "t-2", title: "文言の修正", casmId: "two", slot: "human" },
      ],
    },
  );
  const service = { running: true, generation: "a", updateAvailable: false, gitHead: null };
  const responses: Record<string, unknown> = {
    "/api/projects": [{ name: project, cards: 1, threads: 7, open: 7, outstanding: [] }],
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/inbox"]: {
      hub: { running: true },
      threads,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/diagnostics"]: diagnostics,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/decisions/summary"]: {
      counts: { total: 2, ask: 1, delivery: 0, stop: 1 },
      cursor: 24,
    },
  };
  for (const view of threads)
    responses[`${base}/threads/${view.thread}`] = response(
      view,
      events.filter((e) => e.thread === view.thread),
    );
  await serveWorkspace(page, responses);
  return responses;
}

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  test.describe(`coordinator answer at ${width}px`, () => {
    for (const working of [false, true])
      test(working ? "working" : "pending", async ({ page }) => {
        await page.setViewportSize({ width, height });
        await fixture(page, working);
        await page.goto(workspace);
        const answer = page.getByRole("region", { name: "調整役との会話" }).locator(".msg-answer");
        if (working) {
          await expect(answer).toContainText("作業中");
          await expect(answer).toContainText("配達済み");
        } else {
          await expect(answer).toContainText("配達待ち");
          await expect(answer).toContainText(cases.answered.label);
        }
        const link = answer.getByRole("button", { name: cases.answered.title });
        await expect(link).toBeVisible();
        expect(await answer.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await link.click();
        await expect(page.getByRole("region", { name: "スレッドの会話" })).toContainText(
          cases.answered.title,
        );
      });
  });

  // The last pass drops `display`, as a server from before the shared contract would.
  for (const legacy of [false, true]) {
    test(`list, detail and banner agree at ${width}px${legacy ? " with an older server" : ""}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      const responses = await fixture(page);
      if (legacy) {
        const diagnostics = structuredClone(responses[base + "/diagnostics"]) as {
          coordinator: { display?: unknown };
          threads: Record<string, { display?: unknown }>;
          hub: { slots?: unknown };
        };
        delete diagnostics.hub.slots;
        for (const item of [diagnostics.coordinator, ...Object.values(diagnostics.threads)])
          delete item.display;
        responses[base + "/diagnostics"] = diagnostics;
      }
      const narrow = width < 900;
      const capture = async (name: string) => {
        if (
          process.env.CASM_CAPTURE_ANSWER_SHOTS &&
          !legacy &&
          ["silent", "rejected", "list"].includes(name)
        )
          await page.screenshot({
            path: new URL(`answer-${name}-${width}.png`, shots).pathname,
            animations: "disabled",
          });
        if (process.env.CASM_CAPTURE_WAIT && !legacy && name === "silent")
          await page.screenshot({
            path: new URL(`thread-wait-${width}.png`, shots).pathname,
            animations: "disabled",
          });
        if (process.env.CASM_CAPTURE_DISPLAY_SHOTS && !legacy)
          await page.screenshot({
            path: new URL(`thread-display-${name}-${width}.png`, shots).pathname,
            animations: "disabled",
          });
      };
      await page.goto(workspace);
      const tab = page.getByRole("tab", { name: /スレッド一覧/ });
      const list = page.getByRole("region", { name: "スレッド一覧" });
      const detail = page.getByRole("region", { name: "スレッドの会話" });
      const showList = async () => {
        if (narrow) await tab.click();
      };
      await expect(
        page.getByRole("region", { name: "調整役との会話" }).getByRole("separator"),
      ).toContainText(`${cases.silent.title} が「別スレッド待ち」になりました`);
      await showList();

      // Three threads need the person; waiting for a slot is not one of them.
      if (narrow) await expect(tab.locator(".tab-badge")).toHaveText("3");
      else await expect(detail.locator(".quick-btn")).toHaveCount(3);
      const groups = list.locator(".group");
      await expect(groups.locator(".group-head")).toHaveText([
        /^回答待ち1 件$/,
        /^連絡待ち1 件$/,
        /^確認待ち1 件$/,
        /^別スレッド待ち1 件$/,
        /^再開待ち2 件$/,
        /^処理中1 件$/,
      ]);
      const row = (title: string) =>
        list
          .getByRole("link")
          .filter({ has: page.locator(".thread-row-title", { hasText: title }) });
      await expect(row(cases.asking.title)).toContainText("質問 1");
      await expect(row(cases.answered.title)).not.toContainText(/質問 \d/);
      for (const name of ["answered", "followUp"] as const) {
        await expect(row(cases[name].title)).toContainText("届け待ち 1 件 · 同時実行枠待ち");
        await expect(row(cases[name].title)).not.toHaveClass(/needs-you/);
      }
      await expect(row(cases.rejected.title)).toContainText("質問カードが届いていません");
      await expect(page.locator("#status")).toBeEmpty();
      await expect(row(cases.silent.title)).toContainText("撮影結果を待っています");
      await expect(row(cases.answered.title)).toContainText("配達待ちです");
      await expect(row(cases.rejected.title)).toContainText("直して再送");
      await capture("list");

      for (const name of names) {
        const { title, label } = cases[name];
        await showList();
        const group = groups.filter({ has: page.locator(".thread-row-title", { hasText: title }) });
        await expect(group.locator(".group-head")).toContainText(label);
        await row(title).click();
        await expect(detail.getByRole("heading", { name: title, exact: true })).toBeVisible();
        await expect(detail.locator(".thread-meta .badge").first()).toHaveText(label);

        const banner = detail.getByRole("region", { name: "状態と届け待ち" });
        const answer = detail.getByRole("button", { name: /質問に回答する|質問を開く/ });
        await expect(answer).toHaveCount(name === "asking" ? 1 : 0);
        if (name === "ready") {
          await expect(banner).toHaveCount(0);
          await expect(detail.locator(".guide-box")).toBeVisible();
          continue;
        }
        await expect(detail.locator(".guide-box")).toHaveCount(0);
        await expect(banner.locator(".delivery-heading")).toContainText(label);
        if (name === "asking") {
          await expect(banner).toHaveAttribute("data-attention", "human");
          await capture("asking");
          await answer.click();
          await expect(detail.locator('[data-card="c-2"]')).toHaveClass(/is-flash/);
        } else if (name === "silent") {
          await expect(banner).toHaveAttribute("data-attention", "auto");
          await expect(banner).toContainText(cases.ready.title);
          await expect(banner).toContainText("調整役");
          await expect(banner).toContainText("操作は不要");
          await expect(banner.getByRole("button")).toHaveCount(0);
          await capture(name);
        } else if (label === "連絡待ち") {
          await expect(banner).toHaveAttribute("data-attention", "human");
          await expect(banner).toContainText("605文字");
          await capture(name);
          await banner.getByRole("button", { name: "メッセージを入力して再開" }).click();
          await expect(detail.getByRole("textbox")).toBeFocused();
        } else {
          await expect(banner).toHaveAttribute("data-attention", "auto");
          await expect(banner).toContainText("同時実行数の上限に達しています");
          const slots = banner.getByRole("list", { name: "実行枠の内訳" });
          if (legacy) await expect(banner).toContainText("使用中の実行枠 2 / 1");
          else {
            await expect(slots.getByRole("listitem")).toHaveText([
              "作業枠 1 / 1",
              "人の再開専用枠 1 / 1",
              "調整役枠 0 / 3",
            ]);
            await expect(banner).toContainText(`${project} · codex · 人の再開専用枠`);
          }
          await capture(name);
        }
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
        ).toBeLessThanOrEqual(0);
      }

      // Approved delivery keeps its own presentation even with input queued behind it.
      await showList();
      await row(delivering.title).click();
      await expect(detail.locator(".thread-meta")).toContainText("納品中");
      await expect(detail.getByRole("region", { name: "状態と届け待ち" })).toHaveCount(0);
    });
  }
}
