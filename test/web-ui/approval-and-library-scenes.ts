// Keep the five screens together on the verification sheet within HEIGHT_LIMIT, at one image
// pixel per CSS pixel so the text stays readable. Use only the mocked workspace and plan.
import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import { autoDeliveryLabel } from "../../src/project/auto-delivery.ts";
import { cardsOf } from "../../src/project/derive.ts";
import type { InboxResponse } from "../../src/project/web/types.ts";
import { questionCardProblems } from "./question-card.ts";
import { HEIGHT_LIMIT, SHEET_BUDGET } from "./verify-sheet.ts";
import { at, base, event, project, response, thread } from "./shot-fixture.ts";
import {
  ask,
  challenge,
  images,
  openDecisionShots,
  plan,
  secure,
  shelfPictures,
  worker,
} from "./decision-shots-scenes.ts";

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const pictures = await shelfPictures(browser);
  const widths = [1440, 320, 390, 430];
  const figures: string[] = [];
  async function capture(page: Page, caption: string, card?: Locator) {
    const width = page.viewportSize()!.width;
    const overflow = await page.evaluate(() => {
      const controls = document.querySelectorAll<HTMLElement>(
        ".library-entry button, .library-head button, .decision-option button, .delivery-plan-action",
      );
      return [...controls]
        .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.textContent);
    });
    expect(overflow, caption).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    // The expanded card can be taller than the phone. Capture its entire document
    // rectangle at the original viewport width, with the sticky header back at the top.
    const clip = await card?.evaluate((el) => {
      window.scrollTo(0, 0);
      const { top, bottom } = el.getBoundingClientRect();
      const y = Math.floor(top);
      return { x: 0, y, width: window.innerWidth, height: Math.ceil(bottom) - y };
    });
    const png = await page.screenshot({
      animations: "disabled",
      ...(clip && { fullPage: true, clip }),
    });
    if (clip) expect(png.readUInt32BE(20)).toBe(clip.height);
    figures.push(
      `<figure><figcaption>${width}px　${caption}</figcaption>` +
        `<img src="data:image/png;base64,${png.toString("base64")}"></figure>`,
    );
  }

  for (const width of widths) {
    const page = await browser.newPage({
      viewport: { width, height: 844 },
      colorScheme: "light",
      locale: "ja-JP",
      timezoneId: "Asia/Tokyo",
    });
    try {
      const { responses } = await openDecisionShots(page, pictures);
      await page.route("**" + base + "/threads/" + worker + "/close-challenge", (route) =>
        route.fulfill({ json: { ...challenge, plan } }),
      );
      await page.getByRole("button", { name: "納品案を確認", exact: true }).click();
      const approve = page.getByRole("button", { name: "main への取り込みを承認" }).last();
      await expect(approve).toBeEnabled();
      const current = page.locator(".decision-list > li.is-current");
      await expect(current.locator(".decision-reason")).toContainText("納品前確認");
      await capture(page, "納品案と承認", current);
      await page.locator(".decision-summary").nth(1).click();
      const answer = page.getByRole("textbox", { name: "自由記述（任意）" });
      await answer.fill("スマートフォンでの読みやすさを優先してください。");
      // The expanded card is now the question, not the delivery card captured above.
      await expect(current).toHaveCount(1);
      const seen = {
        badge: (await current.locator(".decision-meta > *").first().textContent()) ?? "",
        question: (await current.locator(".decision-question").textContent()) ?? "",
        answerBox: (await current.getByRole("textbox", { name: "自由記述（任意）" }).count()) > 0,
        approve: (await current.getByRole("button", { name: /取り込みを承認/ }).count()) > 0,
      };
      expect(questionCardProblems(seen, ask.reason), "質問への回答").toEqual([]);
      await capture(page, "質問への回答", current);

      // Show both revised labels in the workspace alongside the thread under review.
      const inbox = responses[base + "/inbox"] as InboxResponse;
      const coord = thread("coord", "調整役", "blocked");
      const confirmation = event(8, "ask", {
        origin: "hub",
        question: "記憶にレビュー手順を追加しますか？",
        options: [
          { label: "追加する", consequence: "次の起動から参照できます。" },
          { label: "見送る", consequence: "記憶を変更しません。" },
        ],
      });
      coord.cards = [...cardsOf([confirmation]).values()];
      const waiting = thread("t-01bb2345", "検索欄の配置を調整する", "review_ready");
      waiting.branch = "casm/01bb2345";
      waiting.delivery = {
        stage: "review",
        owner: "人",
        auto: "検査待ち",
        label: autoDeliveryLabel("検査待ち"),
        next: "納品案を確認する",
        reason: null,
      };
      responses[base + "/inbox"] = {
        ...inbox,
        threads: [coord, ...inbox.threads.filter((t) => t.thread !== "coord"), waiting],
      };
      responses[base + "/threads/coord"] = response(coord, [confirmation]);
      responses[base + "/files"] = {
        files: images.map((path) => ({ path, thread: worker, at, bytes: pictures.get(path)!.length })),
      };
      responses[base + "/memory"] = {
        topics: [{ topic: "review", description: "納品前に確認すること", at }],
      };
      responses[base + "/memory/review"] = {
        topic: "review",
        version: "v1",
        body: "## 納品前に確認すること\n\n画面を変更したら、PC とスマートフォンの両方で表示を確認します。",
        proposals: [],
        cards: [],
      };
      // The three workspace views fit in a shorter viewport. The two expanded cards above
      // set the height of their rows, so these rows keep the whole sheet within HEIGHT_LIMIT.
      await page.setViewportSize({ width, height: 600 });
      await page.goto(secure + "/#/p/" + project);
      await page.reload();
      if (width < 1440) await page.getByRole("tab", { name: /スレッド一覧/ }).click();
      else await expect(page.getByText("確認カード", { exact: true })).toBeVisible();
      const list = page.getByRole("region", { name: "スレッド一覧" });
      await expect(list.locator(".auto-wait-badge")).toHaveText("自動取り込み待ち（検査待ち）");
      const files = list.getByRole("button", { name: /ファイル一覧/ });
      await expect(files).toContainText("5");
      await files.scrollIntoViewIfNeeded();
      await capture(page, "スレッド一覧");
      await files.click();
      const drawer = page.getByRole("dialog", { name: "記憶とファイル" });
      await drawer.locator(".library-group-head").click();
      await expect(drawer.locator(".library-item")).toHaveCount(images.length);
      await capture(page, "ファイル一覧");
      await drawer.getByRole("tab", { name: /記憶/ }).click();
      await drawer.locator(".library-item").click();
      await expect(drawer.locator(".library-reader-body")).toContainText("両方で表示");
      await capture(page, "記憶の内容");
    } finally {
      await page.close();
    }
  }

  expect(figures).toHaveLength(widths.length * 5);
  const gap = 12;
  const sheetWidth = widths.reduce((sum, width) => sum + width + gap, gap);
  const sheet = await browser.newPage({ viewport: { width: sheetWidth, height: 900 } });
  try {
    await sheet.setContent(`<style>
      body { display:grid; grid-auto-flow:column; grid-template-rows:repeat(5, max-content);
        gap:${gap}px; margin:${gap}px; background:#334155; color:white }
      figure { margin:0 } figcaption { padding:4px; font:14px/20px sans-serif } img { display:block }
    </style>${figures.join("")}`);
    await sheet.locator("img").evaluateAll((all) =>
      Promise.all(all.map((img) => (img as HTMLImageElement).decode())),
    );
    const png = await sheet.screenshot({ fullPage: true });
    expect(png.readUInt32BE(16)).toBe(sheetWidth);
    // Fit by the workspace rows, never by cutting a card or scaling the text down.
    expect(png.readUInt32BE(20)).toBeLessThanOrEqual(HEIGHT_LIMIT);
    expect(png.length).toBeLessThanOrEqual(SHEET_BUDGET);
    return png;
  } finally {
    await sheet.close();
  }
}
