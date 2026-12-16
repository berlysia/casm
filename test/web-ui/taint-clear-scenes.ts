// Pictures for verify-shot.ts, at desktop and phone widths. Top row: the form that lifts a
// thread's read-outside marks, on a thread with both marks (what each stops, what was read, the
// required reason and the passkey button). Bottom row: the conversation after the person lifted
// them, with the divider that carries the reason.
import { expect, type Browser } from "@playwright/test";
import { ledgerBasis } from "../../src/project/taint-basis.ts";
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
  const worker = {
    ...thread("t-5d1e7a20", "依存の更新手順を調べて直す", "review_ready"),
    branch: "casm/5d1e7a20",
    deliveryHold: null,
    tainted: true,
    directTainted: true,
    inheritedTainted: true,
    taintMark: 412,
    directTaints: [
      {
        turn: 2,
        at: "2026-12-16T09:05:40.000Z",
        ended: true,
        basis: ledgerBasis({
          calls: [
            {
              at: "2026-12-16T09:05:33.000Z",
              tool: "WebFetch",
              calls: [],
              targets: ["docs.example.com"],
              outcome: "returned",
            },
          ],
          more: 0,
        }),
      },
    ],
  };
  const lifted = {
    ...thread("t-7c2f0b91", "API の仕様を調べて型を直す", "review_ready"),
    branch: "casm/7c2f0b91",
    deliveryHold: null,
    taintMark: null,
    taintCleared: {
      seq: 3,
      at: "2026-12-16T09:20:00.000Z",
      through: 2,
      reason: "差分と報告に外部の文が混ざっていない",
      assurance: "passkey",
    },
  };
  const liftedEvents = [
    event(1, "post", { thread: lifted.thread, text: "仕様を確かめて型を直しました。" }),
    event(2, "turn.finished", {
      thread: lifted.thread,
      origin: "hub",
      turn: 1,
      status: "done",
      tainted: true,
      taintSource: "direct",
    }),
    event(3, "taint.cleared", {
      thread: lifted.thread,
      origin: "human",
      assurance: "passkey",
      through: 2,
      reason: "差分と報告に外部の文が混ざっていない",
    }),
  ];
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 0, ask: 0, stop: 0, delivery: 0 };
  const pictures: string[] = [];
  const after: string[] = [];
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
          threads: [coord, worker, lifted],
          hub: service,
          replies: [],
          coordinator: { agent: "codex", model: null, effort: null },
        },
        [base + "/threads/coord"]: response(coord, []),
        [base + "/threads/" + worker.thread]: response(worker, []),
        [base + "/threads/" + lifted.thread]: response(lifted, liftedEvents),
      });
      await page.goto(workspace + "/t/" + worker.thread);
      const pane = page.locator(".pane-sub");
      await pane.getByRole("tab", { name: /^差分/ }).click();
      await expect(pane.getByText(/見たもの: .*WebFetch/).first()).toBeVisible();
      await expect(
        pane.getByText("取り消すと、直接参照と引き継ぎの両方の印が外れます。"),
      ).toBeVisible();
      await expect(pane.getByText(/^引き継ぎ: .*自動取り込みの設定承認がない間は/)).toBeVisible();
      await pane.getByLabel("取り消す理由（必須）").fill("差分と報告に外部の文が混ざっていない");
      const button = pane.getByRole("button", { name: "passkey で外部参照の印を取り消す" });
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      expect(errors).toEqual([]);
      pictures.push((await page.screenshot()).toString("base64"));

      await page.goto(workspace + "/t/" + lifted.thread);
      const divider = page
        .locator(".pane-sub")
        .getByText(/本人が外部参照の印を取り消しました.*差分と報告に外部の文が混ざっていない/)
        .last();
      await divider.scrollIntoViewIfNeeded();
      await expect(divider).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      expect(errors).toEqual([]);
      after.push((await page.screenshot({ animations: "disabled" })).toString("base64"));
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1846, height: 844 } });
  try {
    const row = (images: string[]) =>
      "<div>" +
      images.map((data) => '<img src="data:image/png;base64,' + data + '">').join("") +
      "</div>";
    await sheet.setContent(
      "<style>body{margin:0;background:#555}div{display:flex;gap:16px;margin-bottom:16px}</style>" +
        row(pictures) +
        row(after),
    );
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
