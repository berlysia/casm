import { expect, test, type Locator, type Page } from "@playwright/test";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import type { Card } from "../../src/project/types.ts";
import {
  at,
  event,
  origin,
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

// The longest name a project can have.
const name = "customer-support-knowledge-base-renewal2";
const api = "/api/p/" + name;
const workspace = origin + "/#/p/" + name;
const runningId = "t-0123abce";
const waitingId = "t-0123abcf";
const runningTitle = "比較結果の整理と報告書の下書き";

function card(seq: number, owner: string, question: string): Card {
  return {
    card: `c-${seq}`,
    seq,
    thread: owner,
    question,
    options: [
      { label: "表にまとめる", consequence: "項目ごとに見比べられます。" },
      { label: "文章で書く", consequence: "経緯まで伝わります。" },
    ],
    recommended: 0,
    cardSha256: "hash",
    origin: "agent",
    about: null,
    irreversible: false,
    proceeding: true,
    tainted: false,
    answered: null,
    withdrawn: null,
  };
}

async function open(page: Page, path = "") {
  const coord = {
    ...thread("coord", "調整役", "idle"),
    cards: [card(8, "coord", "報告の形式はどうしますか")],
  };
  const running = {
    ...thread(runningId, runningTitle, "working"),
    createdSeq: 3,
    requestSeq: 2,
    cards: [card(9, runningId, "比較の軸はどうしますか")],
  };
  const waiting = {
    ...thread(waitingId, "報告書の校正", "waiting"),
    casmId: "not-started",
    createdSeq: 5,
    requestSeq: 4,
    after: [runningId],
  };
  const threads = [coord, running, waiting];
  const events = [
    event(1, "message", { origin: "human", text: "比較して報告書にまとめてください。" }),
    event(2, "thread.requested", { title: running.title, agent: "codex" }),
    event(3, "thread.created", { thread: runningId, requestSeq: 2, origin: "hub" }),
    event(4, "thread.requested", { title: waiting.title, agent: "codex" }),
    event(5, "thread.created", { thread: waitingId, requestSeq: 4, origin: "hub" }),
    event(6, "reply", {
      text: "整理は t-0123abce、校正は t-0123abcf、以前の調査は t-0123abcd に任せています。",
    }),
    event(7, "protocol.rejected", {
      feedback: true,
      action: "thread.send",
      target: "t-0123abcd",
      reason: "unknown thread",
    }),
  ];
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const diagnostics = diagnoseProject(
    {
      schemaVersion: 1,
      name,
      repo: "/demo",
      createdAt: at,
      coordinator: "codex",
      agents: ["codex"],
      autonomy: { coordinatorTurns: 4, threadSendsPerDay: 10 },
    },
    events,
    threads,
    { running: true, ssh: null, activeCount: 1, maxConcurrent: 3, activeWorkers: [] },
  );
  await serveWorkspace(page, {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [api + "/diagnostics"]: diagnostics,
    [api + "/files"]: { files: [] },
    [api + "/memory"]: { topics: [] },
    [api + "/decisions/summary"]: { counts: { total: 2, ask: 2, stop: 0, delivery: 0 } },
    [api + "/inbox"]: {
      threads,
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [api + "/threads/coord"]: response(coord, events),
    [api + "/threads/" + runningId]: response(running, [
      event(3, "thread.created", { thread: runningId, agent: "codex" }),
      event(10, "thread.base", { thread: runningId, targetRef: "refs/heads/main", origin: "hub" }),
      event(11, "thread.started", { thread: runningId, origin: "hub" }),
    ]),
  });
  await page.goto(workspace + path);
}

async function fits(page: Page) {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(0);
}

async function shown(locator: Locator) {
  await expect(locator).toBeVisible();
  expect(
    await locator.evaluate(
      (el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1,
    ),
    locator.toString(),
  ).toBe(true);
}

async function apart(locators: Locator[]) {
  const boxes = await Promise.all(locators.map((locator) => locator.boundingBox()));
  for (const [i, box] of boxes.entries())
    if (i) expect(boxes[i - 1]!.x + boxes[i - 1]!.width).toBeLessThanOrEqual(box!.x + 0.5);
}

async function capture(page: Page, label: string) {
  if (process.env.CASM_CAPTURE_CLARITY)
    await page.screenshot({
      path: new URL(`conversation-clarity-${label}.png`, shots).pathname,
      animations: "disabled",
    });
}

for (const width of [1440, 390]) {
  test(`the conversation tells who works on what at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await open(page);
    const main = page.getByRole("region", { name: "調整役との会話" });
    const row = (title: string) => main.locator(".thread-start").filter({ hasText: title });
    await expect(row(runningTitle).locator(".badge")).toHaveText("作業中");
    await expect(row("報告書の校正").locator(".badge")).toHaveText("開始待ち");
    for (const title of [runningTitle, "報告書の校正"]) {
      const body = row(title).locator(".thread-start-row");
      await shown(body.locator(".badge"));
      await apart([body.locator(".sys-text"), body.locator(".badge"), body.locator("time")]);
      expect((await body.locator(".thread-start-title").boundingBox())!.width).toBeGreaterThan(60);
    }
    await expect(main.locator(".chat")).not.toContainText("thread.created");

    const notes = [
      [main.locator('[data-card="c-8"] .card-note'), "調整役が"],
      [main.locator('[data-card="c-9"] .card-note'), "スレッドが"],
    ] as const;
    for (const [note, asker] of notes) {
      await expect(note).toContainText(asker + "その答えに合わせてやり直します");
      // Measure the last line: it must hold more than a stray character or two.
      const last = await note.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return [...range.getClientRects()].at(-1)!.width;
      });
      expect(last).toBeGreaterThan(40);
    }

    const ids = main.locator(".id-text");
    expect(await ids.count()).toBeGreaterThan(5);
    for (const id of await ids.all())
      expect(await id.evaluate((el) => el.getClientRects().length)).toBe(1);
    await fits(page);
    await capture(page, `cards-${width}`);
    await row(runningTitle).scrollIntoViewIfNeeded();
    await capture(page, `rows-${width}`);
  });

  test(`the header and tabs identify the project and thread at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await open(page, "/t/" + runningId);
    const crumbs = page.getByRole("navigation", { name: "現在位置" });
    await shown(crumbs.getByRole("link", { name }));
    await expect(crumbs.getByText(runningTitle, { exact: true })).toBeVisible();
    await apart([crumbs, page.locator(".header-actions")]);
    if (width === 390) {
      const tabs = page.getByRole("tablist", { name: "表示する欄" });
      for (const label of ["調整役", "スレッド一覧", runningTitle])
        await shown(tabs.getByRole("tab", { name: label }).locator("> span").first());
    }
    const sub = page.getByRole("region", { name: "スレッドの会話" });
    await expect(sub.getByText("作業の起点を決めました: main")).toBeVisible();
    await expect(sub.getByText("作業を開始しました")).toBeVisible();
    await expect(sub.locator(".chat")).not.toContainText(/thread\.\w+/);
    await fits(page);
    await capture(page, `header-${width}`);
  });
}
