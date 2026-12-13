import { expect, test } from "./fixtures.ts";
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
  workspace,
} from "./shot-fixture.ts";

test.use({
  baseURL: origin,
  browserName: "firefox",
  launchOptions: process.env.FIREFOX_BIN ? { executablePath: process.env.FIREFOX_BIN } : {},
  colorScheme: "dark",
  timezoneId: "Asia/Tokyo",
});

const workerId = "t-00000001";
const at = "2026-12-08T03:00:00+09:00";
const title =
  "WebUI: 調整役モデル・effort表示と切替UIの配置ビジュアル案作成・実装とモバイル端末での動作確認・スクリーンショットの撮影";
const states = [
  // A blocked report without a card has no question to answer.
  ["blocked", "待ち先不明"],
  ["review_ready", "確認待ち"],
  ["done", "完了"],
] as const;

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  test(`thread status notices keep their text and time on one line at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.clock.setFixedTime(new Date(at));
    const coordinator = thread("coord", "調整役", "idle");
    const worker = { ...thread(workerId, title, "done"), createdAt: at, createdSeq: 4 };
    const events = states.map(([state], index) =>
      event(index + 1, "report", { at, about: workerId, state, origin: "hub" }),
    );
    const service = { running: true, generation: "a", updateAvailable: false, gitHead: null };
    await serveWorkspace(page, {
      "/api/projects": [{ name: project, cards: 0, threads: 1, open: 0, outstanding: [] }],
      "/api/system": { staticHash, web: service, hub: service },
      [base + "/inbox"]: {
        hub: { running: true },
        threads: [coordinator, worker],
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/files"]: { files: [] },
      [base + "/memory"]: { topics: [] },
      [base + "/decisions/summary"]: {
        counts: { total: 0, ask: 0, delivery: 0, stop: 0 },
        cursor: 4,
      },
      [base + "/threads/coord"]: response(coordinator, events),
      [base + "/threads/" + workerId]: response(worker, []),
    });
    await page.goto(workspace);

    const pane = page.getByRole("region", { name: "調整役との会話" });
    const notices = pane.getByRole("separator").filter({ hasText: "になりました" });
    await expect(notices).toHaveCount(states.length);
    for (const [, label] of states) {
      const notice = notices.filter({ hasText: `が「${label}」になりました` });
      const link = notice.getByRole("button", { name: title, exact: true });
      const time = notice.locator("time");
      await expect(link).toBeInViewport();
      await expect(link).toHaveAttribute("title", title);
      await expect(link).toHaveCSS("text-overflow", "ellipsis");
      expect(await link.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
        true,
      );
      await expect(time).toHaveAttribute("datetime", at);
      await expect(time).toHaveText("03:00");
      const rowBox = (await notice.boundingBox())!;
      const linkBox = (await link.boundingBox())!;
      const textBox = (await notice.getByText(`が「${label}」になりました`).boundingBox())!;
      const timeBox = (await time.boundingBox())!;
      expect(rowBox.height).toBeLessThanOrEqual(28);
      expect(textBox.x).toBeGreaterThanOrEqual(linkBox.x + linkBox.width);
      expect(timeBox.x).toBeGreaterThanOrEqual(textBox.x + textBox.width);
      expect(timeBox.x + timeBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
      expect(timeBox.y).toBeLessThan(textBox.y + textBox.height);
      expect(textBox.y).toBeLessThan(timeBox.y + timeBox.height);
    }

    expect(
      await page.evaluate(() =>
        [
          document.documentElement,
          ...document.querySelectorAll(".conversation-scroll, .chat"),
        ].every((element) => element.scrollWidth <= element.clientWidth),
      ),
    ).toBe(true);
    await expect(page.locator("#status")).toBeEmpty();
    if (process.env.CASM_CAPTURE_STATUS_NOTICE_SHOTS) {
      await page.screenshot({
        path: new URL(`thread-status-notice-${width}.png`, shots).pathname,
        animations: "disabled",
      });
    }

    await notices.first().getByRole("button", { name: title, exact: true }).click();
    const threadPane = page.getByRole("region", { name: "スレッドの会話" });
    await expect(threadPane.getByRole("heading", { name: title, exact: true })).toBeVisible();
  });
}
