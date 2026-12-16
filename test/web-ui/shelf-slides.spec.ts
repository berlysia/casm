// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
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
});

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  test(`review shelf slides alongside the thread at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    await page.setViewportSize({ width, height });
    const id = "t-00000001";
    const worker = thread(id, "レビュー画面の改善", "review_ready");
    const coord = thread("coord", "調整役", "idle");
    const service = { running: true, generation: "a", updateAvailable: false, gitHead: null };
    const before = id + "/shots/before.png";
    const after = id + "/shots/after 2.png";
    const note = id + "/notes.txt";
    const events = [
      event(1, "message", {
        thread: id,
        origin: "human",
        text: "レビュー画面の変更前と変更後を比較したいです。",
      }),
      event(2, "post", {
        thread: id,
        text: "変更前の画面を撮影しました。次に、確認に必要な情報をまとめます。",
      }),
      event(3, "message", {
        thread: id,
        origin: "human",
        text: "差分と会話が一緒に読めるかも確認してください。",
      }),
      event(4, "post", {
        thread: id,
        text: "変更後の画面を棚に置きました。左右の矢印キーで変更前と比較できます。",
      }),
    ];
    await serveWorkspace(page, {
      "/api/models": { agents: [] },
      [base + "/diagnostics"]: null,
      "/api/projects": [{ name: project, cards: 0, threads: 1, open: 1, outstanding: [] }],
      "/api/system": { staticHash, web: service, hub: service },
      [base + "/inbox"]: {
        hub: { running: true },
        threads: [coord, worker],
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/memory"]: { topics: [] },
      [base + "/files"]: {
        files: [
          { path: note, thread: id },
          { path: after, thread: id },
          { path: "coord/other.txt", thread: "coord" },
        ],
      },
      [base + "/files/" + note]: { text: "変更点のメモ" },
      [base + "/decisions/summary"]: {
        counts: { total: 0, ask: 0, delivery: 0, stop: 0 },
        cursor: 4,
      },
      [base + "/threads/coord"]: response(coord, []),
      [base + "/threads/" + id]: { ...response(worker, events), images: [before, after] },
    });
    await page.route("**/shelf/**", (route) =>
      route.fulfill({
        path: new URL(
          "review-" + (route.request().url().includes("before") ? "before" : "after") + "-1440.png",
          shots,
        ).pathname,
      }),
    );
    await page.goto(workspace + "/t/" + id);
    const pane = page.locator(".pane-sub");
    await pane.getByRole("tab", { name: "ファイル 3" }).click();
    const open = pane.locator(".shot").filter({ hasText: "after 2.png" });
    await open.click();
    const modal = page.getByRole("dialog", { name: "保存済みのファイル" });
    const view = modal.getByRole("region", { name: "スライドショー" });
    const chat = modal.getByRole("region", { name: "スレッド" });
    const image = view.locator(".slide-image img");
    const zoom = view.locator("output");
    const button = (name: string) => modal.getByRole("button", { name, exact: true });
    const link = modal.getByRole("link", { name: "別タブで開く" });
    const capture = async (suffix: string) => {
      await expect
        .poll(() =>
          modal.evaluate((el) =>
            [el, document.documentElement].every(
              (node) =>
                node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight,
            ),
          ),
        )
        .toBe(true);
      if (process.env.CASM_CAPTURE_SLIDES)
        await page.screenshot({
          path: new URL("shelf-slides-" + suffix + ".png", shots).pathname,
          animations: "disabled",
        });
    };
    await expect(view).toContainText("2 / 3");
    await expect(image).toHaveAttribute("alt", "shots/after 2.png");
    await expect(chat).toContainText("変更後の画面を棚に置きました");
    const left = (await view.boundingBox())!;
    const right = (await chat.boundingBox())!;
    if (width === 1440) expect(left.x + left.width).toBeLessThanOrEqual(right.x);
    else expect(left.y + left.height).toBeLessThanOrEqual(right.y);
    await expect(link).toHaveAttribute("href", base + "/shelf/" + id + "/shots/after%202.png");
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    await expect(image).toHaveAttribute("width", /\d+/);
    const fit = (await image.boundingBox())!.width;
    await capture(String(width));
    await button("拡大").click();
    expect((await image.boundingBox())!.width).toBeGreaterThan(fit);
    await button("縮小").click();
    expect((await image.boundingBox())!.width).toBeCloseTo(fit, 0);
    await button("等倍").click();
    await expect(zoom).toHaveText("100%");
    await button("拡大").click();
    await expect(zoom).toHaveText("125%");
    expect(
      await view.locator(".slide-stage").evaluate((el) => {
        el.scrollTo(100, 100);
        return el.scrollLeft > 0 && el.scrollTop > 0;
      }),
    ).toBe(true);
    await capture("zoom-" + width);
    await button("フィット").click();
    expect((await image.boundingBox())!.width).toBe(fit);
    await button("フィット").focus();
    await page.keyboard.press("ArrowRight");
    await expect(view).toContainText("変更点のメモ");
    await page.keyboard.press("ArrowLeft");
    await expect(view).toContainText("2 / 3");
    if (width === 390) {
      expect(
        await chat.locator(".conversation-scroll").evaluate((el) => {
          const bottom = el.scrollTop;
          el.scrollTop = 0;
          return bottom > 0 && el.scrollTop === 0;
        }),
      ).toBe(true);
    }
    await button("前へ").click();
    await expect(image).toHaveAttribute("alt", "shots/before.png");
    await button("次へ").click();
    await page.keyboard.press("ArrowRight");
    await expect(view).toContainText("変更点のメモ");
    await expect(link).toHaveAttribute("href", base + "/shelf/" + note);
    await page.keyboard.press("ArrowLeft");
    await expect(view).toContainText("2 / 3");
    await button("shots/before.png").click();
    await expect(view).toContainText("1 / 3");
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
    await open.click();
    await button("閉じる").click();
    await expect(modal).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}
