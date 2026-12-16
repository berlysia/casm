// Pictures for verify-shot.ts: an open run of status lines in the coordinator's conversation.
// Its lines hang from the heading on a rail, and words that were no reply show whole among them
// instead of folding a second time.
// Fixture data only; whoever runs it owns the browser and decides where the PNG goes.
import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import {
  base,
  event,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

export const widths = [1440, 390] as const;
export const aside =
  "見守り役の Claude Code から、本人の了承つきで 2 件の指摘が届きました。互いに独立しているので、別々のスレッドに頼みます。";
export const reply = "2 件の指摘を、別々のスレッドに頼みました。";
const tests = {
  ...thread("t-1a2b3c4d", "返信漏れの通知の後に毎回落ちるテスト 8 件を直す", "working"),
  createdSeq: 3,
};
const rows = {
  ...thread("t-5e6f7a8b", "会話画面の状態の行で、長い検査の失敗理由が時刻に重なる問題を直す", "working"),
  createdSeq: 4,
};

export async function openNesting(page: Page) {
  const coord = thread("coord", "調整役", "idle");
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const events = [
    event(1, "message", { origin: "human", text: "届いた指摘を進めてください。" }),
    event(2, "turn.finished", { origin: "hub", turn: 1 }),
    event(5, "reply", { text: reply }),
  ];
  await serveWorkspace(page, {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/decisions/summary"]: { counts: { total: 0, ask: 0, stop: 0, delivery: 0 } },
    [base + "/inbox"]: {
      threads: [coord, tests, rows],
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/threads/coord"]: { ...response(coord, events), asides: { 2: aside } },
  });
  await page.goto(workspace);
  const pane = page.locator(".pane-main");
  const toggle = pane.locator(".status-run-toggle");
  await expect(toggle).toHaveCount(1);
  await expect(toggle).toContainText("経過 3 件");
  await expect(toggle).toContainText("返信以外の発言 1");
  return { pane, toggle };
}

// The run's lines sit inside its rail, indented under the heading's arrow, and the words that
// were no reply are one of them, whole and unfolded.
export async function expectNested(pane: Locator) {
  const block = pane.locator(".status-run-block");
  const lines = block.locator(".status-run-rows > [data-seq]");
  await expect(lines).toHaveCount(3);
  await expect(block.locator(".status-run-body")).toHaveCSS("opacity", "1");
  await expect(block.locator("details")).toHaveCount(0);
  await expect(block.getByText(aside)).toBeVisible();
  const geometry = await block.evaluate((element) => {
    const left = (selector: string) =>
      element.querySelector(selector)!.getBoundingClientRect().left;
    const rail = element.querySelector<HTMLElement>(".status-run-rows")!;
    return {
      heading: left(".status-run-toggle"),
      rail: rail.getBoundingClientRect().left,
      railWidth: getComputedStyle(rail).borderInlineStartWidth,
      lines: [...rail.children].map((line) => line.getBoundingClientRect().left),
      right: element.getBoundingClientRect().right,
      widest: Math.max(...[...rail.children].map((line) => line.getBoundingClientRect().right)),
    };
  });
  expect(geometry.railWidth).toBe("2px");
  expect(geometry.rail).toBeGreaterThan(geometry.heading + 4);
  for (const left of geometry.lines) expect(left).toBeGreaterThan(geometry.rail + 8);
  expect(geometry.widest).toBeLessThanOrEqual(geometry.right + 0.5);
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const figures: string[] = [];
  for (const width of widths) {
    const page = await browser.newPage({
      viewport: { width, height: 844 },
      locale: "ja-JP",
      timezoneId: "Asia/Tokyo",
      colorScheme: "dark",
    });
    try {
      const { pane, toggle } = await openNesting(page);
      await toggle.click();
      await expectNested(pane);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const png = await page.screenshot({ animations: "disabled" });
      figures.push(
        `<figure><figcaption>${width}px　まとめた行を開いたところ（中身は左の線に沿って字下げ、返信ではない発言は本文のまま）</figcaption><img src="data:image/png;base64,${png.toString("base64")}"></figure>`,
      );
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1878, height: 900 } });
  try {
    await sheet.setContent(`<!doctype html><style>
      body {display:grid;grid-template-columns:1440px 390px;gap:16px;margin:16px;background:#555}
      figure {margin:0} figcaption {color:white;font:600 14px sans-serif;margin-bottom:4px} img {display:block}
    </style>${figures.join("")}`);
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
