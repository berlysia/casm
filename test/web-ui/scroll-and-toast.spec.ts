import { expect, test as baseTest, type Locator, type Page } from "@playwright/test";
import type { Event } from "../../src/project/types.ts";
import {
  base,
  event,
  response,
  serveWorkspace,
  shots,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

const coord = thread("coord", "調整役", "idle");
const design = thread("t-0000000a", "配色を確認", "blocked");
const layout = thread("t-0000000b", "一覧を調整", "idle");
design.cards = [
  {
    card: "c-12",
    seq: 12,
    thread: design.thread,
    question: "濃い背景の配色で進めますか？",
    options: [{ label: "この配色で進める", consequence: "変更を次の確認に回す" }],
    recommended: 0,
    cardSha256: "",
    origin: "agent",
    about: null,
    irreversible: true,
    proceeding: false,
    tainted: false,
    answered: null,
    withdrawn: null,
  },
];
const latestCoord = "確認が終わりました。次の依頼を入力できます。";

function history(id: string, start: number): Event[] {
  return Array.from({ length: 24 }, (_, i) => {
    const human = i % 2 === 0;
    return event(start + i, human ? "message" : id === "coord" ? "reply" : "post", {
      thread: id,
      origin: human ? "human" : "agent",
      text: human
        ? `項目 ${i + 1} の表示と操作を小さい画面で確かめてください。`
        : `項目 ${i + 1} の確認が終わりました。表示したまま次の操作に進めます。`,
    });
  });
}

const distanceFromEnd = (scroll: Locator) =>
  scroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
const expectAtEnd = async (scroll: Locator) => {
  await expect.poll(() => distanceFromEnd(scroll)).toBeLessThanOrEqual(1);
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
};

const test = baseTest.extend({
  page: async ({ page }, use) => {
    const faults: string[] = [];
    page.on("pageerror", (error) => faults.push(error.message));
    await page.exposeFunction("reportCasmCspViolation", (text: string) => faults.push(text));
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (e) => {
        void window.reportCasmCspViolation(e.effectiveDirective);
      });
      // Drive the project's refresh through the same event as the backend, without binding a port.
      const Native = window.EventSource;
      window.EventSource = class extends Native {
        constructor(url: string | URL) {
          super(url);
          if (!String(url).startsWith("/api/p/") || !String(url).endsWith("/events")) return;
          this.close();
          window.addEventListener("fixture-change", () => this.dispatchEvent(new Event("changed")));
        }
      };
    });
    await use(page);
    expect(faults).toEqual([]);
  },
});

async function fixture(page: Page) {
  const events = [
    ...history("coord", 1).filter((entry) => entry.seq !== 12),
    event(25, "reply", { text: latestCoord, replyTo: 1 }),
  ];
  const designEvents = history(design.thread, 101);
  const views = [coord, design, layout];
  const system = { running: true, generation: "A", gitHead: null, updateAvailable: false };
  const data: Record<string, unknown> = {
    [base + "/inbox"]: {
      hub: { running: true },
      threads: views,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/diagnostics"]: null,
    [base + "/decisions/summary"]: {
      counts: { total: 1, ask: 1, delivery: 0, stop: 0 },
      cursor: 1,
    },
    [base + "/memory"]: { topics: [] },
    [base + "/files"]: { files: [] },
    [base + "/threads/coord"]: response(coord, events),
    [base + "/threads/" + design.thread]: response(design, designEvents),
    [base + "/threads/" + layout.thread]: response(layout, history(layout.thread, 201)),
    "/api/system": { staticHash, web: system, hub: system },
  };
  await serveWorkspace(page, data);
  await page.route("**/live", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: 'retry: 600000\n\nevent: live\ndata: {"running":true,"steps":[],"text":""}\n\n',
    }),
  );
  return { events, data };
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 900, height: 900 },
  { width: 1440, height: 900 },
]) {
  test(`opens overflowing chats at the bottom at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const { events, data } = await fixture(page);
    await page.goto(workspace);
    const main = page.locator(".pane-main");
    const scroll = main.locator(".chat-scroll");
    const subScroll = page.locator(".pane-sub .chat-scroll");
    const tabs = page.getByRole("tablist", { name: "表示する欄" });
    await expectAtEnd(scroll);
    await expect(main.getByText(latestCoord)).toBeInViewport();
    await expect(main.getByRole("textbox", { name: "調整役への発言", exact: true })).toBeInViewport();
    await expect(page.locator("header.topbar")).toBeInViewport();
    await expect(page.locator("style,[style]")).toHaveCount(0);
    if (viewport.width === 390) {
      await expect(tabs).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(844);
      if (process.env.CASM_CAPTURE_WEB_SHOTS) {
        await page.screenshot({ path: new URL("mobile-bottom-start.png", shots).pathname });
      }
      await page.setViewportSize({ width: 390, height: 520 });
      await expectAtEnd(scroll);
      await expect(main.getByRole("textbox", { name: "調整役への発言", exact: true })).toBeInViewport();
      await expect(tabs).toBeInViewport();
      await page.setViewportSize(viewport);
      await expectAtEnd(scroll);
    }
    if (viewport.width < 1100) await tabs.getByRole("tab", { name: /スレッド一覧/ }).click();
    await page.getByRole("link", { name: /配色を確認/ }).click();
    await expectAtEnd(subScroll);
    if (viewport.width !== 390) return;

    // Returning to a thread keeps its reading position.
    await subScroll.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect.poll(() => distanceFromEnd(subScroll)).toBeGreaterThan(80);
    await tabs.getByRole("tab", { name: /調整役/ }).click();
    await tabs.getByRole("tab", { name: /配色を確認/ }).click();
    await expect.poll(() => subScroll.evaluate((el) => el.scrollTop)).toBe(0);
    await tabs.getByRole("tab", { name: /スレッド一覧/ }).click();
    await page.getByRole("link", { name: /一覧を調整/ }).click();
    await expect(subScroll.locator('[data-seq="224"]')).toBeInViewport();
    await expectAtEnd(subScroll);
    await tabs.getByRole("tab", { name: /調整役/ }).click();

    await expectAtEnd(scroll);
    await scroll.evaluate((el) => {
      el.scrollTop -= 40;
    });
    await expect.poll(() => distanceFromEnd(scroll)).toBe(40);
    const publish = async (seq: number, text: string, view = coord) => {
      events.push(event(seq, "reply", { text }));
      data[base + "/threads/coord"] = response(view, events);
      await page.evaluate(() => window.dispatchEvent(new Event("fixture-change")));
      await expect(main.getByText(text)).toBeAttached();
    };
    await publish(26, "新着の返信です。", { ...coord, state: "working" });
    await expectAtEnd(scroll);
    await expect(main.getByText("調整役が作業中…")).toBeInViewport();
    const box = (await scroll.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -350);
    await expect.poll(() => distanceFromEnd(scroll)).toBeGreaterThan(80);
    const reading = await scroll.evaluate((el) => el.scrollTop);
    await publish(27, "過去ログを読んでいる間に届いた返信です。");
    expect(await scroll.evaluate((el) => el.scrollTop)).toBe(reading);

    await main.getByRole("button", { name: /未回答の質問 .* 件へ移動/ }).click();
    await expect(main.getByText(design.cards[0]!.question)).toBeInViewport();
    await expect.poll(() => distanceFromEnd(scroll)).toBeGreaterThan(80);
    await main.getByRole("button", { name: /返信元 #1/ }).click();
    await expect(main.locator('[data-seq="1"]')).toBeInViewport();
    await expect.poll(() => distanceFromEnd(scroll)).toBeGreaterThan(80);
  });
}

test("dismisses info and success after the unpaused time, and keeps progress and errors", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  await fixture(page);
  const challenge = Promise.withResolvers<void>();
  await page.route(`**${base}/cards/c-12/challenge`, async (route) => {
    await challenge.promise;
    await route.fulfill({
      status: 403,
      json: { error: "この端末の passkey を確認できませんでした" },
    });
  });
  await page.route(`**${base}/say`, (route) => route.fulfill({ json: { seq: 80 } }));
  try {
    await page.goto(workspace);
    const toast = page.locator("#status");
    const refresh = page.getByRole("button", { name: "最新状態を再取得" });
    await refresh.click();
    await expect(toast).toContainText("最新の状態を読み込みました");
    await page.clock.fastForward(2500);
    // Calling refresh twice produces exactly the same text and starts a new lifetime.
    await refresh.click();
    await expect(refresh).toBeEnabled();
    await page.clock.fastForward(2000);
    await expect(toast).toBeVisible();

    await toast.hover();
    await page.clock.fastForward(5000);
    await expect(toast).toBeVisible();
    await toast.getByRole("button", { name: "閉じる" }).focus();
    await page.mouse.move(0, 0);
    await page.clock.fastForward(5000);
    await expect(toast).toBeVisible();
    await refresh.focus();
    await page.clock.fastForward(1850);
    await expect(toast).toBeHidden();

    const main = page.locator(".pane-main");
    await main.getByRole("textbox", { name: "調整役への発言", exact: true }).fill("変更を確認しました。");
    await main.getByRole("button", { name: "調整役に送る" }).click();
    await expect(toast).toHaveClass(/status-ok/);
    await page.clock.fastForward(4000);
    await expect(toast).toBeHidden();

    await main.getByRole("button", { name: /未回答の質問 .* 件へ移動/ }).click();
    await main.getByRole("button", { name: /この配色で進める/ }).click();
    await expect(toast).toContainText("passkey で確かめています…");
    await page.clock.fastForward(8000);
    await expect(toast).toBeVisible();
    challenge.resolve();
    await expect(toast).toHaveClass(/status-error/);
    await page.clock.fastForward(5000);
    await expect(toast).toContainText("この端末の passkey を確認できませんでした");
    await expect(toast).toBeVisible();
    await expect(page.locator("style,[style]")).toHaveCount(0);
    if (process.env.CASM_CAPTURE_WEB_SHOTS) {
      await page.screenshot({ path: new URL("toast-auto-dismiss.png", shots).pathname });
    }
    await toast.getByRole("button", { name: "閉じる" }).click();
    await expect(toast).toBeHidden();
  } finally {
    challenge.resolve();
  }
});
