// One picture of the delivery hold form before a hold is set, for verify-shot.ts: the reason
// field and the passkey button, at desktop and phone widths.
import { expect, type Browser } from "@playwright/test";
import {
  base,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = thread("coord", "調整役", "idle");
  const worker = {
    ...thread("t-0be1d0c3", "設定画面の配色を変更", "review_ready"),
    branch: "casm/0be1d0c3",
    deliveryHold: null,
  };
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 0, ask: 0, stop: 0, delivery: 0 };
  const pictures: string[] = [];
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
    try {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await serveWorkspace(page, {
        "/api/system": { staticHash, web: service, hub: service },
        "/api/models": { agents: [] },
        [base + "/diagnostics"]: null,
        [base + "/files"]: { files: [] },
        [base + "/memory"]: { topics: [] },
        [base + "/decisions/summary"]: { counts, cursor: 0 },
        [base + "/inbox"]: {
          threads: [coord, worker],
          hub: service,
          replies: [],
          coordinator: { agent: "codex", model: null, effort: null },
        },
        [base + "/threads/coord"]: response(coord, []),
        [base + "/threads/" + worker.thread]: response(worker, []),
      });
      await page.goto(workspace + "/t/" + worker.thread);
      const pane = page.locator(".pane-sub");
      await pane.getByRole("tab", { name: /^差分/ }).click();
      await pane.getByLabel("納品前に本人が確認する理由（任意）").fill("画面を本人が確認");
      const button = pane.getByRole("button", { name: "passkey でこの案件だけ納品前に確認する" });
      await expect(button).toBeInViewport({ ratio: 1 });
      // The field's focus ring reaches 4px below it (2px outline, 2px offset) and must clear the button.
      const field = (await pane.getByLabel("納品前に本人が確認する理由（任意）").boundingBox())!;
      const below = (await button.boundingBox())!;
      expect(below.y - (field.y + field.height)).toBeGreaterThanOrEqual(6);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      expect(errors).toEqual([]);
      pictures.push((await page.screenshot()).toString("base64"));
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1846, height: 844 } });
  try {
    await sheet.setContent(
      "<style>body{display:flex;gap:16px;margin:0;background:#555}</style>" +
        pictures.map((data) => '<img src="data:image/png;base64,' + data + '">').join(""),
    );
    await sheet
      .locator("img")
      .evaluateAll((images) =>
        Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
      );
    return await sheet.screenshot();
  } finally {
    await sheet.close();
  }
}
