// verify-shot.ts captures both widths. The attachment itself is a screenshot of
// this fixture while waiting, so the sheet never needs a real project or file.
import { createHash } from "node:crypto";
import { expect, type Browser } from "@playwright/test";
import {
  base,
  event,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = thread("coord", "調整役", "idle");
  const worker = thread("t-aabbccdd", "会話欄の幅を調整", "idle");
  const id = worker.thread;
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const pictures: string[] = [];
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
    try {
      const host = { thread: id, origin: "hub" as const };
      const events = [
        event(1, "preview.requested", { thread: id }),
        event(2, "preview.started", { ...host, request: 1 }),
        event(3, "preview.finished", {
          ...host,
          request: 1,
          ok: false,
          reason: "会話欄が画面の右端から 12px はみ出しています",
        }),
        event(4, "preview.requested", { thread: id }),
        event(5, "preview.started", { ...host, request: 4 }),
      ];
      await serveWorkspace(page, {
        "/api/system": { staticHash, web: service, hub: service },
        "/api/models": { agents: [] },
        [base + "/diagnostics"]: null,
        [base + "/files"]: { files: [], retired: { [id + "/verify-8.png"]: "c42ef538ba".repeat(4) } },
        [base + "/memory"]: { topics: [] },
        [base + "/decisions/summary"]: { counts: { total: 0, ask: 0, stop: 0, delivery: 0 }, cursor: 0 },
        [base + "/inbox"]: {
          threads: [coord, worker],
          hub: service,
          replies: [],
          coordinator: { agent: "codex", model: null, effort: null },
        },
        [base + "/threads/coord"]: response(coord, []),
        [base + "/threads/" + id]: response(worker, events),
      });
      await page.goto(workspace + "/t/" + id);
      const pane = page.locator(".pane-sub");
      const waiting = pane.getByText(/撮影結果を待っています/).last();
      await expect(waiting).toBeInViewport();
      const image = await page.screenshot({ animations: "disabled" });
      const sha256 = createHash("sha256").update(image).digest("hex");
      const name = "preview-5.png";
      const path = "human/att/" + sha256 + "/" + name;
      await page.route("**" + base + "/shelf/" + path, (route) =>
        route.fulfill({ contentType: "image/png", body: image }),
      );
      events.push(
        event(6, "file.put", { ...host, preview: 5, path: id + "/" + name }),
        event(7, "preview.finished", {
          ...host,
          request: 4,
          ok: true,
          attachments: [{ id: path, name, sha256, bytes: image.length, mime: "image/png" }],
        }),
      );
      await page.reload();
      const photo = pane.getByRole("button", { name: name + " を拡大" }).locator("img");
      await expect(photo).toBeInViewport();
      await photo.evaluate((img: HTMLImageElement) => img.decode());
      await expect(pane.getByText(/画面の撮影を依頼しました/).last()).toBeInViewport();
      await expect(waiting).toBeInViewport();
      await expect(pane.getByText(/12px はみ出しています/)).toBeInViewport();
      await expect(pane.getByText(/画面の検査に通り、撮影しました/)).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      events.push(
        event(9, "file.put", { ...host, started: 8, path: id + "/verify-8.png" }),
        event(11, "capture.retired", { ...host, put: 9, path: id + "/verify-8.png" }),
      );
      await page.reload();
      const removed = pane.getByText("画像は削除済みです。このコミットから再撮影できます").first();
      await expect(removed).toContainText("c42ef538ba");
      await removed.scrollIntoViewIfNeeded();
      await expect(removed).toBeInViewport();
      await photo.evaluate((img: HTMLImageElement) => img.decode());
      pictures.push((await page.screenshot({ animations: "disabled" })).toString("base64"));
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
    await sheet.locator("img").evaluateAll((images) =>
      Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
    );
    return await sheet.screenshot();
  } finally {
    await sheet.close();
  }
}
