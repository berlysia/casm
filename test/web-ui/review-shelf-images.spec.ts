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

const id = "t-00000001";
const images = ["shots/before.png", "shots/after.PNG"];
const documents = ["notes.txt", "report.md"];
const patch = `diff --git a/src/theme.ts b/src/theme.ts
--- a/src/theme.ts
+++ b/src/theme.ts
@@ -1,2 +1,2 @@
-export const accent = "blue";
+export const accent = "green";
 export const radius = 8;
`;

async function open(page: Page, width: number, height: number, names: string[]) {
  await page.setViewportSize({ width, height });
  const worker = { ...thread(id, "配色の見直し", "review_ready"), branch: "casm/theme" };
  const coord = thread("coord", "調整役", "idle");
  const service = { running: true, generation: "a", updateAvailable: false, gitHead: null };
  await serveWorkspace(page, {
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
      files: names.map((name) => ({
        path: `${id}/${name}`,
        thread: id,
        bytes: 48_000,
        at: "2026-12-08T01:42:00Z",
      })),
    },
    [base + "/files/" + id + "/report.md"]: { text: "# 確認の報告" },
    [base + "/decisions/summary"]: {
      counts: { total: 0, ask: 0, delivery: 0, stop: 0 },
      cursor: 1,
    },
    [base + "/threads/coord"]: response(coord, []),
    [base + "/threads/" + id]: {
      ...response(worker, [event(1, "post", { thread: id, text: "配色を変更しました。" })]),
      images: names.filter((name) => images.includes(name)).map((name) => `${id}/${name}`),
      diff: {
        branch: "casm/theme",
        files: " src/theme.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)",
        patch,
        truncated: false,
      },
    },
  });
  await page.route("**/shelf/**", (route) => {
    const name = route.request().url().includes("before") ? "before" : "after";
    return route.fulfill({ path: new URL(`review-${name}-1440.png`, shots).pathname });
  });
  await page.goto(`${workspace}/t/${id}`);
  return page.locator(".pane-sub");
}

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  test(`the diff tab lists only images and the shelf tab lists every file at ${width}px`, async ({
    page,
  }) => {
    const pane = await open(page, width, height, [...documents, ...images]);
    const capture = async (name: string) => {
      for (const img of await pane.locator(".shot img").all())
        await expect
          .poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth))
          .toBeGreaterThan(0);
      if (process.env.CASM_CAPTURE_REVIEW_SHELF)
        await page.screenshot({
          path: new URL(`review-shelf-images-${name}-${width}.png`, shots).pathname,
          animations: "disabled",
        });
    };
    const names = pane.locator(".shot-name");
    const modal = page.getByRole("dialog", { name: "棚のファイル" });
    const view = modal.getByRole("region", { name: "スライドショー" });

    await pane.getByRole("tab", { name: "差分 1" }).click();
    await expect(names).toHaveText(images);
    await expect(pane.locator(".shots")).toContainText("棚の画像（2 件）");
    await expect(pane.locator(".diff-file-block")).toBeVisible();
    await capture("diff");

    // The slides opened here step through the images alone.
    await pane.locator(".shot").last().click();
    await expect(view).toContainText("2 / 2");
    await page.keyboard.press("ArrowRight");
    await expect(view).toContainText("1 / 2");
    await expect(view.locator(".slide-image img")).toHaveAttribute("alt", images[0]!);
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);

    await pane.getByRole("tab", { name: "棚 4" }).click();
    await expect(names).toHaveText([...images, ...documents]);
    await expect(pane.locator(".shots")).toContainText("棚のファイル（4 件）");
    await capture("shelf");
    await pane.locator(".shot").filter({ hasText: "report.md" }).click();
    await expect(view).toContainText("4 / 4");
    await expect(view.getByRole("heading", { name: "確認の報告" })).toBeVisible();
  });
}

test("the diff tab has no shelf panel when the thread shelved no images", async ({ page }) => {
  const pane = await open(page, 1440, 900, documents);
  // Wait for the shelf, so that an empty diff tab is not just a list still loading.
  await expect(pane.getByRole("tab", { name: "棚 2" })).toBeVisible();
  await pane.getByRole("tab", { name: "差分 1" }).click();
  await expect(pane.locator(".diff-file-block")).toBeVisible();
  await expect(pane.locator(".shots")).toHaveCount(0);
  await pane.getByRole("tab", { name: "棚 2" }).click();
  await expect(pane.locator(".shot-name")).toHaveText(documents);
});
