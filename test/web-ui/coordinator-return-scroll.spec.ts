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
  browserName: "firefox",
  launchOptions: process.env.FIREFOX_BIN ? { executablePath: process.env.FIREFOX_BIN } : {},
  hasTouch: true,
  colorScheme: "light",
});

const secure = origin.replace("http:", "https:");
const worker = thread("t-00000001", "表示の確認", "idle");
const coord = thread("coord", "調整役", "idle");

async function fixture(page: Page) {
  const logs = Array.from({ length: 150 }, (_, i) =>
    event(i + 1, i % 2 ? "post" : "message", {
      origin: i % 2 ? "agent" : "human",
      text:
        i % 2
          ? `確認 ${i + 1} 件目の結果です。画面に反映しました。`
          : `項目 ${i + 1} の表示を確認してください。`,
    }),
  );
  const system = { running: true, generation: "A", gitHead: null, updateAvailable: false };
  await serveWorkspace(
    page,
    {
      "/api/system": { staticHash, web: system, hub: system },
      [base + "/inbox"]: {
        hub: { running: true },
        threads: [
          coord,
          {
            ...worker,
            delivery: { label: "統合待ち", owner: "worker", next: "取り込みを確認する" },
          },
        ],
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/diagnostics"]: null,
      [base + "/decisions/summary"]: {
        counts: { total: 0, ask: 0, stop: 0, delivery: 0 },
        cursor: 150,
      },
      [base + "/memory"]: { topics: [] },
      [base + "/files"]: { files: [] },
      [base + "/threads/" + worker.thread]: response(worker, [
        event(201, "post", { thread: worker.thread, text: "表示を確認しました。" }),
      ]),
    },
    secure,
  );
  await page.route(/\/threads\/coord(\/events)?\?/, (route) => {
    const url = new URL(route.request().url());
    const slice = eventPage(logs, url.searchParams);
    return route.fulfill({
      json: url.pathname.endsWith("/events")
        ? slice
        : { ...response(coord, slice.events), ...slice },
    });
  });
  await page.addInitScript(() => {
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
  return async () => {
    const seq = logs.length + 1;
    logs.push(event(seq, "post", { text: `新着 ${seq} 件目の確認が終わりました。` }));
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-change")));
    await expect(page.locator(`.pane-main [data-seq="${seq}"]`)).toBeAttached();
  };
}

function metrics(scroll: Locator) {
  return scroll.evaluate((el) => ({
    top: el.scrollTop,
    gap: el.scrollHeight - el.clientHeight - el.scrollTop,
    height: el.clientHeight,
  }));
}

// Force a native layout with no scroll range between the tab commit and its first
// paint. Firefox clamps the offset itself and queues a scroll event. The history
// then has its original dimensions, so a size change alone cannot detect the reset.
async function reflowOnReturn(scroll: Locator) {
  await scroll.evaluate((el) => {
    const content = el.firstElementChild as HTMLElement;
    const workspace = el.closest(".workspace")!;
    const observer = new MutationObserver(() => {
      if (!workspace.classList.contains("tab-coord")) return;
      observer.disconnect();
      content.hidden = true;
      void el.scrollHeight;
      content.hidden = false;
    });
    observer.observe(workspace, { attributes: true, attributeFilter: ["class"] });
  });
}

for (const width of [360, 390, 900]) {
  for (const source of ["list", "thread"] as const) {
    test(`coordinator returns from ${source} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      const publish = await fixture(page);
      await page.goto(secure + "/#/p/" + project);
      const main = page.locator(".pane-main");
      const scroll = main.locator(".conversation-scroll");
      const latest = main.getByRole("button", { name: "最新へ" });
      const tabs = page.getByRole("tablist", { name: "表示する欄" });
      const leave = async () => {
        await tabs.getByRole("tab", { name: /スレッド一覧/ }).click();
        await expect(page.locator(".pane-list")).toBeVisible();
        if (source === "thread") {
          await page.getByRole("link", { name: /表示の確認/ }).click();
          await expect(
            page.locator(".pane-sub").getByText("表示を確認しました。"),
          ).toBeInViewport();
        }
      };
      const back = async () => {
        if (width === 390) await reflowOnReturn(scroll);
        if (width < 760) await tabs.getByRole("tab", { name: /調整役/ }).click();
        else await main.getByRole("textbox").focus();
        await expect(main).toBeVisible();
      };
      const atEnd = async () => {
        await expect(scroll.locator("[data-row]").last()).toBeInViewport();
        const pos = await metrics(scroll);
        expect(pos.gap).toBeLessThanOrEqual(1);
        expect(pos.top).toBeGreaterThan(0);
      };
      await expect(scroll.locator("[data-row]")).toHaveCount(50);
      await atEnd();
      const before = await metrics(scroll);
      await leave();
      if (width < 760) await expect(main).toBeHidden();
      else await expect(main).toBeInViewport();
      await publish();
      await back();
      await atEnd();
      const returned = await metrics(scroll);
      await expect(latest).toBeHidden();
      if (width < 760) {
        expect((await main.locator(".coordinator-status").boundingBox())!.height).toBe(42);
        expect(
          await page.evaluate(() => ({
            horizontalOverflow: document.documentElement.scrollWidth - innerWidth,
            documentTop: document.scrollingElement!.scrollTop,
          })),
        ).toEqual({ horizontalOverflow: 0, documentTop: 0 });
        if (width === 390 && process.env.CASM_CAPTURE_WEB_SHOTS)
          await page.screenshot({
            path: new URL(`coordinator-return-${source}-390.png`, shots).pathname,
          });
      }

      await scroll.evaluate((el) => {
        el.scrollTop = Math.round(el.scrollTop / 2);
      });
      await expect(latest).toBeVisible();
      const reading = await metrics(scroll);
      expect(reading.top).toBeGreaterThan(0);
      expect(reading.gap).toBeGreaterThan(80);
      await leave();
      await publish();
      await back();

      await expect.poll(async () => (await metrics(scroll)).top).toBe(reading.top);
      await expect(latest).toBeVisible();
      await publish();
      const restored = await metrics(scroll);
      expect(restored.top).toBe(reading.top);
      await test.info().attach("scroll-positions", {
        body: JSON.stringify({ before, returned, reading, restored }),
        contentType: "application/json",
      });
      await latest.click();
      await atEnd();
      await expect(latest).toBeHidden();
    });
  }
}
