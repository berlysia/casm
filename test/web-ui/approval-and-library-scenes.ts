// Keep the five screens together on the verification sheet, even when the individual
// regression scenes exceed its height budget. Use only the mocked workspace and plan.
import { expect, type Browser, type Page } from "@playwright/test";
import { at, base, project } from "./shot-fixture.ts";
import {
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
  const figures: string[] = [];
  async function capture(page: Page, caption: string) {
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
    const png = await page.screenshot({ animations: "disabled" });
    figures.push(
      `<figure><figcaption>${width}px　${caption}</figcaption>` +
        `<img src="data:image/png;base64,${png.toString("base64")}"></figure>`,
    );
  }

  for (const width of [1440, 320, 390, 430]) {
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
      await approve.scrollIntoViewIfNeeded();
      if (width === 430) await capture(page, "納品案と承認");
      await page.locator(".decision-summary").nth(1).click();
      const answer = page.getByRole("textbox", { name: "自由記述（任意）" });
      await answer.fill("スマートフォンでの読みやすさを優先してください。");
      await answer.scrollIntoViewIfNeeded();
      if (width === 390) await capture(page, "質問への回答");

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
      await page.goto(secure + "/#/p/" + project);
      if (width < 1440) await page.getByRole("tab", { name: /スレッド一覧/ }).click();
      const list = page.getByRole("region", { name: "スレッド一覧" });
      const files = list.getByRole("button", { name: /ファイル一覧/ });
      await expect(files).toContainText("5");
      await files.scrollIntoViewIfNeeded();
      if (width === 320 || width === 1440) await capture(page, "スレッド一覧");
      await files.click();
      const drawer = page.getByRole("dialog", { name: "記憶とファイル" });
      await drawer.locator(".library-group-head").click();
      await expect(drawer.locator(".library-item")).toHaveCount(images.length);
      if (width === 390) await capture(page, "ファイル一覧");
      await drawer.getByRole("tab", { name: /記憶/ }).click();
      await drawer.locator(".library-item").click();
      await expect(drawer.locator(".library-reader-body")).toContainText("両方で表示");
      if (width === 430) await capture(page, "記憶の内容");
    } finally {
      await page.close();
    }
  }

  const sheet = await browser.newPage({ viewport: { width: 1960, height: 900 } });
  try {
    await sheet.setContent(`<style>
      body { display:flex; flex-wrap:wrap; gap:12px; margin:12px; background:#334155; color:white }
      figure { margin:0 } figcaption { padding:4px } img { display:block }
    </style>${figures.join("")}`);
    await sheet.locator("img").evaluateAll((all) =>
      Promise.all(all.map((img) => (img as HTMLImageElement).decode())),
    );
    return await sheet.screenshot({ fullPage: true });
  } finally {
    await sheet.close();
  }
}
