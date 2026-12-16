// Test data and pictures for the conversation, header and tabs. This module only describes the
// scenes; whoever runs it owns the browser and decides where the PNG goes.
import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import type { Card } from "../../src/project/types.ts";
import {
  at,
  event,
  openStatusRuns,
  origin,
  response,
  serveWorkspace,
  shots,
  staticHash,
  thread,
} from "./shot-fixture.ts";

// The longest name a project can have.
export const name = "customer-support-knowledge-base-renewal2";
const api = "/api/p/" + name;
const workspace = origin + "/#/p/" + name;
export const runningId = "t-0123abce";
export const waitingId = "t-0123abcf";
export const runningTitle = "比較結果の整理と報告書の下書き";
export const waitingTitle = "報告書の校正";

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

export async function openScene(page: Page, path = "") {
  const coord = {
    ...thread("coord", "調整役", "idle"),
    cards: [card(8, "coord", "報告の形式はどうしますか")],
  };
  const running = {
    ...thread(runningId, runningTitle, "working"),
    deliveryHold: {
      seq: 12,
      at,
      from: runningId,
      origin: "agent" as const,
      reason: "画面を本人が確認してから納品",
    },
    createdSeq: 3,
    requestSeq: 2,
    cards: [card(9, runningId, "比較の軸はどうしますか")],
  };
  const waiting = {
    ...thread(waitingId, waitingTitle, "waiting"),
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
      event(running.deliveryHold.seq, "delivery.hold", {
        ...running.deliveryHold,
        thread: runningId,
        hold: true,
      }),
      event(13, "delivery.hold.refused", {
        thread: runningId,
        reason: "納品前確認はすでに指定されています",
      }),
    ]),
  });
  await page.goto(workspace + path);
}

// A browser may report slightly less than 1 for a box that starts between two pixels.
const whole = { ratio: 0.98 };
const mainPane = (page: Page) => page.locator(".pane-main");
const subPane = (page: Page) => page.locator(".pane-sub");

type Scene = {
  label: string;
  width: number;
  height: number;
  path?: string;
  // Brings the subject into view, checks that all of it shows, and returns what to photograph.
  take: (page: Page) => Promise<Buffer>;
};

// Crops keep the sheet at one image pixel per CSS pixel, so breaks and overlaps stay readable.
export const scenes: Scene[] = [
  ...[360, 390].map((width): Scene => ({
    label:
      width +
      "px　下端の安全領域と添付画像（" +
      (width === 360 ? "アップロード中" : "送信前") +
      "）",
    width,
    height: width === 360 ? 780 : 844,
    take: showPreview,
  })),
  ...[1440, 390].map((width): Scene => ({
    label: width + "px　スレッド一覧の納品前確認",
    width,
    height: 844,
    take: async (page) => {
      if (width === 390) await page.getByRole("tab", { name: /スレッド一覧/ }).click();
      const list = page.getByRole("region", { name: "スレッド一覧" });
      const held = list.getByRole("link", { name: runningTitle });
      await expect(held.getByText("納品前確認（スレッドからの申請）", { exact: true }))
        .toBeInViewport(whole);
      const waiting = list.getByRole("link", { name: waitingTitle });
      await expect(waiting).toBeVisible();
      await expect(waiting).not.toContainText("納品前確認");
      expect(await list.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      return page.screenshot();
    },
  })),
  ...[1440, 390].map((width): Scene => ({
    label: width + "px　納品前確認の指定と解除",
    width,
    height: 844,
    path: "/t/" + runningId,
    take: async (page) => {
      const pane = subPane(page);
      await expect(pane.getByText(/申請を受け付けませんでした.*すでに指定/)).toBeVisible();
      await pane.getByRole("tab", { name: /^差分/ }).click();
      await expect(pane.getByText("納品前確認を指定中（スレッドからの申請）")).toBeInViewport(whole);
      await expect(pane.getByText("画面を本人が確認してから納品")).toBeInViewport(whole);
      await expect(pane.getByRole("button", { name: /passkey で納品前確認を解除/ }))
        .toBeInViewport(whole);
      return page.screenshot();
    },
  })),
  {
    label: "1440px　ヘッダー",
    width: 1440,
    height: 600,
    path: "/t/" + runningId,
    take: async (page) => {
      // The loading shell also has a topbar, which is replaced when the workspace mounts.
      const header = page.locator(".topbar").filter({ hasText: runningTitle });
      await expect(header.getByText(runningTitle, { exact: true })).toBeVisible();
      return header.screenshot();
    },
  },
  {
    label: "1440px　作業中と開始待ちの行、調整役とスレッドのカード",
    width: 1440,
    height: 900,
    take: async (page) => {
      await showConversation(page);
      return mainPane(page).screenshot();
    },
  },
  {
    label: "390px　作業中と開始待ちの行、ID、調整役とスレッドのカード",
    width: 390,
    height: 844,
    take: async (page) => {
      await showConversation(page);
      return page.screenshot();
    },
  },
  {
    label: "360px　調整役の会話欄と1行の見出し",
    width: 360,
    height: 780,
    take: async (page) => {
      const pane = mainPane(page);
      const head = pane.locator(".pane-head");
      const detail = pane.getByRole("checkbox", { name: "詳細ログを表示", exact: true });
      await expect(detail).toBeVisible();
      await expect(detail).toHaveAccessibleName("詳細ログを表示");
      expect((await head.boundingBox())!.height).toBeLessThanOrEqual(44);
      expect(await head.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      const box = (await pane.boundingBox())!;
      expect([box.x, box.width]).toEqual([0, 360]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
      // The first screen, as a phone shows it, so the gain in height stays visible.
      return page.screenshot();
    },
  },
  {
    label: "1440px　作業開始と納品前確認の申請受理・拒否",
    width: 1440,
    height: 844,
    path: "/t/" + runningId,
    take: async (page) => {
      await showEvents(page);
      return subPane(page).screenshot();
    },
  },
  {
    label: "390px　ヘッダーとタブ、納品前確認の申請受理・拒否",
    width: 390,
    height: 844,
    path: "/t/" + runningId,
    take: async (page) => {
      await showEvents(page);
      return page.screenshot();
    },
  },
  {
    label: "390px　一覧の状態と ID",
    width: 390,
    height: 844,
    take: async (page) => {
      await page.getByRole("tab", { name: /スレッド一覧/ }).click();
      const list = page.locator(".pane-list");
      for (const id of [runningId, waitingId])
        await expect(list.getByText(id, { exact: true })).toBeInViewport(whole);
      return page.screenshot();
    },
  },
];

async function showPreview(page: Page) {
  const { width, height } = page.viewportSize()!;
  const form = mainPane(page).locator(".composer");
  const send = form.locator("button[type=submit]").first();
  const add = form.getByRole("button", { name: "添付", exact: true });
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
    "content",
    /viewport-fit=cover/,
  );
  await expect(send).toBeVisible();
  const bottom = () => send.evaluate((el) => el.getBoundingClientRect().bottom);
  const before = await bottom();
  const inset = 34;
  await page.evaluate(
    (px) => document.documentElement.style.setProperty("--safe-bottom", px + "px"),
    inset,
  );
  expect(before - (await bottom())).toBeCloseTo(inset, 0);
  async function checkControls() {
    for (const control of [form.getByRole("textbox"), add, send]) {
      await expect(control).toBeInViewport(whole);
      expect(await control.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(
        height - inset,
      );
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await checkControls();

  const held = Promise.withResolvers<void>();
  const photo = "作業画面.png";
  const image = await readFile(new URL("coordinator-compact-390.png", shots));
  const uploads: string[] = [];
  await page.route("**/attachments/upload?*", async (route) => {
    const name = new URL(route.request().url()).searchParams.get("name")!;
    uploads.push(name);
    if (name === photo) await held.promise;
    const mime = name === photo ? "image/png" : "text/plain";
    const bytes = route.request().postDataBuffer()!.length;
    await route.fulfill({ json: { attachment: { name, mime, bytes, id: "stage:" + name } } });
  });
  const strip = form.getByRole("list", { name: "送信前の添付" });
  const remove = strip.getByRole("button", { name: photo + " を外す" });
  let shot: Buffer | undefined;
  try {
    await add.click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "写真・ファイルを選ぶ" }).click();
    await (
      await chooser
    ).setFiles([
      { name: photo, mimeType: "image/png", buffer: image },
      { name: "メモ.txt", mimeType: "text/plain", buffer: Buffer.from("確認用") },
    ]);
    await expect(strip).toContainText("メモ.txt");
    await expect(send).toBeDisabled();
    await expect(strip).toContainText("アップロード中");
    await expect
      .poll(() =>
        strip
          .locator("canvas")
          .evaluate((canvas: HTMLCanvasElement) =>
            canvas
              .getContext("2d")!
              .getImageData(0, 0, canvas.width, canvas.height)
              .data.some(Boolean),
          ),
      )
      .toBe(true);
    await expect(remove).toBeInViewport(whole);
    await checkControls();
    if (width === 360) shot = await page.screenshot();
  } finally {
    held.resolve();
  }
  await expect(send).toBeEnabled();
  await expect(strip.locator("canvas")).toBeInViewport(whole);
  await checkControls();
  shot ??= await page.screenshot();
  await remove.click();
  await expect(strip.locator("canvas")).toHaveCount(0);
  await expect(strip.getByRole("listitem")).toHaveCount(1);
  await expect(strip).toContainText("メモ.txt");
  expect(uploads.toSorted()).toEqual([photo, "メモ.txt"].toSorted());
  return shot;
}

// Makes the window tall enough for the whole conversation, so nothing depends on scrolling.
async function unroll(page: Page, pane: Locator) {
  const scroll = pane.locator(".chat-scroll");
  await expect(async () => {
    const hidden = await scroll.evaluate((el) => el.scrollHeight - el.clientHeight);
    const { width, height } = page.viewportSize()!;
    if (hidden > 0) await page.setViewportSize({ width, height: height + hidden });
    expect(hidden).toBe(0);
  }).toPass({ timeout: 10_000 });
}

async function showConversation(page: Page) {
  const rows = mainPane(page).locator(".thread-start");
  const cards = mainPane(page).locator(".msg-card");
  await openStatusRuns(mainPane(page));
  // The states arrive after the rows.
  await expect(rows.locator(".badge")).toHaveCount(2);
  await expect(cards).toHaveCount(2);
  await unroll(page, mainPane(page));
  for (const part of [...(await rows.all()), ...(await cards.all())])
    await expect(part).toBeInViewport(whole);
}

async function showEvents(page: Page) {
  await expect(subPane(page).getByText("作業を開始しました", { exact: true })).toBeVisible();
  await unroll(page, subPane(page));
  for (const text of [
    "作業の起点を決めました: main",
    "作業を開始しました",
    "納品前確認（スレッドからの申請）: 画面を本人が確認してから納品",
    "納品前確認の申請を受け付けませんでした: 納品前確認はすでに指定されています",
  ])
    await expect(subPane(page).getByText(text, { exact: true })).toBeInViewport(whole);
}

// One PNG holding every scene, for a check that can keep only one picture.
export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const figures: string[] = [];
  for (const { label, width, height, path, take } of scenes) {
    const page = await browser.newPage({
      viewport: { width, height },
      colorScheme: "light",
      locale: "ja-JP",
      timezoneId: "Asia/Tokyo",
    });
    try {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await openScene(page, path);
      const shot = await take(page);
      expect(errors, label).toEqual([]);
      figures.push(
        `<figure><figcaption>${label}</figcaption><img src="data:image/png;base64,${shot.toString("base64")}"></figure>`,
      );
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1480, height: 900 } });
  try {
    await sheet.setContent(
      `<!doctype html><style>
        body { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 16px; margin: 16px; background: #555; }
        figure { margin: 0; }
        figcaption { margin-bottom: 4px; color: #fff; font: 600 14px sans-serif; }
        img { display: block; }
      </style>${figures.join("")}`,
    );
    await sheet
      .locator("img")
      .evaluateAll((images) =>
        Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
      );
    return await sheet.screenshot({ fullPage: true });
  } finally {
    await sheet.close();
  }
}
