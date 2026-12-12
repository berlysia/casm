import { expect, test } from "./fixtures.ts";
import type { Page } from "@playwright/test";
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
});

const titles = [
  "レビュー画面の改善",
  "WebUI: 差分内棚ファイルのスライドショー＋右側スレッド並列モーダル実装",
  "通知の文面を短くする",
  "モバイル表示の修正",
  "納品バナーの統一",
  "調整役の読み位置を保つ",
  "長い出力の折りたたみ",
  "配色の見直し",
  "添付の再送",
  "失敗時の案内",
];
const first = "t-00000001";
const spec = "human/docs/spec.md";
const attached = "human/att/" + "a".repeat(64) + "/依頼の画面.png";
const pad = (n: number) => String(n).padStart(2, "0");
const entry = (path: string, at: string) => ({
  path,
  at,
  bytes: 48_000,
  thread: path.split("/", 1)[0]!,
});
// 12 files in each of 10 threads, the first thread being the most recently updated.
const threadFiles = titles.flatMap((_, t) =>
  Array.from({ length: 12 }, (_, n) =>
    entry(
      `t-${String(t + 1).padStart(8, "0")}/` +
        (n === 0 ? "report.md" : `shots/screen-${pad(n)}.png`),
      `2026-12-${pad(12 - t)}T10:${pad(59 - n)}:00Z`,
    ),
  ),
);
const files = [
  ...threadFiles,
  entry(spec, "2026-12-01T00:00:00Z"),
  entry(attached, "2026-12-02T00:00:00Z"),
];

async function fits(page: Page, selector: string) {
  await expect
    .poll(() =>
      page.evaluate(
        (s) =>
          [document.documentElement, ...document.querySelectorAll(s)]
            .filter((el) => el.scrollWidth > el.clientWidth)
            .map((el) => el.className || el.tagName),
        selector,
      ),
    )
    .toEqual([]);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollHeight <= document.documentElement.clientHeight,
    ),
  ).toBe(true);
}

async function open(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  const coord = thread("coord", "調整役", "idle");
  const workers = titles.map((title, n) =>
    thread(`t-${String(n + 1).padStart(8, "0")}`, title, "working"),
  );
  const service = { running: true, generation: "a", updateAvailable: false, gitHead: null };
  const events = [
    event(1, "message", { thread: first, origin: "human", text: "画面を棚に置いてください。" }),
    event(2, "file.put", { thread: first, path: first + "/report.md" }),
    event(3, "post", { thread: first, text: "画面 11 枚と報告を棚に置きました。" }),
  ];
  await serveWorkspace(page, {
    "/api/projects": [{ name: project, cards: 0, threads: 10, open: 10, outstanding: [] }],
    "/api/system": { staticHash, web: service, hub: service },
    [base + "/inbox"]: {
      hub: { running: true },
      threads: [coord, ...workers],
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/memory"]: { topics: [] },
    [base + "/files"]: { files },
    [base + "/files/" + first + "/report.md"]: { text: "# 確認の報告\n\n**全件**を確認しました。" },
    [base + "/files/" + spec]: { text: "# 画面の仕様\n\n共通の決まり。" },
    [base + "/decisions/summary"]: {
      counts: { total: 0, ask: 0, delivery: 0, stop: 0 },
      cursor: 3,
    },
    [base + "/threads/coord"]: response(coord, []),
    [base + "/threads/" + first]: response(workers[0]!, events),
  });
  await page.route("**/shelf/**", (route) =>
    route.fulfill({ path: new URL("review-after-1440.png", shots).pathname }),
  );
}

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  test(`the shelf folds 122 files by thread and opens them as slides at ${width}px`, async ({
    page,
  }) => {
    const capture = async (name: string) => {
      if (process.env.CASM_CAPTURE_SHELF)
        await page.screenshot({
          path: new URL(`shelf-by-thread-${name}-${width}.png`, shots).pathname,
          animations: "disabled",
        });
    };
    await open(page, width, height);
    await page.goto(workspace);
    if (width === 390) await page.getByRole("tab", { name: /スレッド一覧/ }).click();
    await page
      .getByRole("region", { name: "スレッド一覧" })
      .getByRole("button", { name: /^棚/ })
      .click();

    const drawer = page.getByRole("dialog", { name: "記憶と棚" });
    const heads = drawer.locator(".library-group-head");
    const items = drawer.locator(".library-item");
    const group = drawer.getByRole("button", { name: new RegExp("^" + titles[0]) });
    await expect(heads).toHaveCount(12);
    await expect(heads.nth(0)).toContainText("プロジェクト共通");
    await expect(heads.nth(2)).toContainText(/レビュー画面の改善\s*12 件/);
    await expect(items).toHaveText([/docs\/spec\.md/]);
    await expect(group).toHaveAttribute("aria-expanded", "false");
    await fits(page, ".library, .library-body, .library-list");
    await capture("groups");

    await group.click();
    await expect(items).toHaveCount(13);
    await fits(page, ".library, .library-body, .library-list");
    await capture("group-open");

    // Slides start at the chosen file, hold only that thread's files and stack on the drawer.
    const chosen = drawer.getByRole("button", { name: /^shots\/screen-03\.png/ });
    await chosen.click();
    const slides = page.getByRole("dialog", { name: "棚のファイル" });
    const view = slides.getByRole("region", { name: "スライドショー" });
    const image = view.locator(".slide-image img");
    const link = slides.getByRole("link", { name: "別タブで開く" });
    await expect(view).toContainText("4 / 12");
    await expect(image).toHaveAttribute("alt", "shots/screen-03.png");
    await expect(slides.getByRole("region", { name: "スレッド" })).toContainText(
      "画面 11 枚と報告を棚に置きました",
    );
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("href", `${base}/shelf/${first}/shots/screen-03.png`);
    await expect(image).toHaveAttribute("width", /\d+/);
    await fits(page, ".shelf-slides");
    await capture("slides");
    const fit = (await image.boundingBox())!.width;
    await view.getByRole("button", { name: "拡大" }).click();
    expect((await image.boundingBox())!.width).toBeGreaterThan(fit);

    await view.getByRole("button", { name: "次へ" }).click();
    await expect(image).toHaveAttribute("alt", "shots/screen-04.png");
    await expect(page).toHaveURL(/screen-04\.png/);
    for (const n of ["03", "02", "01"]) {
      await page.keyboard.press("ArrowLeft");
      await expect(image).toHaveAttribute("alt", `shots/screen-${n}.png`);
    }
    await page.keyboard.press("ArrowLeft");
    await expect(view.getByRole("heading", { name: "確認の報告" })).toBeVisible();
    // The conversation's own link works while its file is not the current slide.
    await page.keyboard.press("ArrowRight");
    await expect(view).toContainText("2 / 12");
    await slides.locator(".sys-divider").getByRole("button", { name: "開く" }).click();
    await expect(view).toContainText("1 / 12");

    await page.keyboard.press("Escape");
    await expect(slides).toHaveCount(0);
    await expect(drawer).toBeVisible();
    await expect(chosen).toBeFocused();

    // Files without a thread keep the reader.
    await drawer.getByRole("button", { name: /^docs\/spec\.md/ }).click();
    await expect(drawer.getByRole("heading", { name: "画面の仕様" })).toBeVisible();
    await expect(slides).toHaveCount(0);
    await fits(page, ".library, .library-body, .library-list, .library-reader");
    await capture("common");
    if (width === 390) await drawer.getByRole("button", { name: "一覧へ" }).click();

    await drawer.getByRole("searchbox").fill("配色");
    await expect(heads).toHaveCount(1);
    await expect(items).toHaveCount(12);
    await drawer.getByRole("searchbox").fill("");
    await group.click();
    await drawer.getByRole("button", { name: "スレッドの棚へ移動" }).click();
    await expect(drawer).toBeHidden();

    const pane = page.locator(".pane-sub");
    await expect(pane.getByRole("tab", { name: "棚 12" })).toHaveAttribute("aria-selected", "true");
    await expect(pane.locator(".shot")).toHaveCount(12);
    await fits(page, ".pane-sub, .sub-toolbar");
    await capture("thread");
    await pane.locator(".shot").filter({ hasText: "screen-05" }).click();
    await expect(image).toHaveAttribute("alt", "shots/screen-05.png");
    await page.keyboard.press("Escape");
    await expect(slides).toHaveCount(0);

    // From the conversation the slides open alone and close back to it.
    await pane.getByRole("tab", { name: "会話" }).click();
    await pane.locator(".sys-divider").getByRole("button", { name: "開く" }).click();
    await expect(view).toContainText("1 / 12");
    await expect(drawer).toBeHidden();
    await slides.getByRole("button", { name: "閉じる" }).click();
    await expect(slides).toHaveCount(0);
    await expect(drawer).toBeHidden();
    await expect(page).not.toHaveURL(/library=/);
  });
}
