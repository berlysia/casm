// One picture of the coordinator's messages for verify-shot.ts: on phones the time, number and
// reply sit below the bubble, which takes the whole row; on a desktop pane they stand beside it.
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

const long = [
  "t-0be1d0c3 は長く確認待ちのまま、報告が見えていない。必要なら報告の再掲を頼む。",
  "今日の casm へのフィードバックは上限 5 件に達している。",
].join("");
// A long title, so the line under the answer has to shorten it beside the state.
const title = "推奨どおりのカードの答えが担当に伝わらず、「未回答」と誤って報告される問題を直す";

const middle = (box: { y: number; height: number }) => box.y + box.height / 2;

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = thread("coord", "調整役", "idle");
  const worker = {
    ...thread("t-0be1d0c3", title, "review_ready"),
    cards: [
      {
        card: "c-5668",
        seq: 5668,
        thread: "t-0be1d0c3",
        question:
          "本文に出る c-番号と t-番号の横に、帳簿から引いた今の状態を出します。形と、同じカードの催促を絞るかを決めたいです。",
        options: [
          { label: "文字の小札、催促は24時間に1回", consequence: "狭い画面でも読めます。" },
          { label: "色の点だけ", consequence: "場所を取りません。" },
        ],
        recommended: 0,
        cardSha256: "hash",
        origin: "agent" as const,
        about: null,
        irreversible: false,
        proceeding: true,
        tainted: false,
        answered: {
          option: 1,
          label: "文字の小札、催促は24時間に1回",
          seq: 5669,
          at: "2026-12-08T10:41:00+09:00",
        },
        withdrawn: null,
      },
    ],
  };
  const events = [
    event(5670, "message", { origin: "human", text: "いまの状況を教えてください。" }),
    event(5671, "reply", { text: "確認します。" }),
    event(5672, "reply", { text: long }),
    event(5673, "message", {
      origin: "human",
      text: "本文に出る c-番号と t-番号の横に、帳簿から引いた今の状態を出してください。",
    }),
  ];
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 0, ask: 0, stop: 0, delivery: 0 };
  const pictures: string[] = [];
  for (const width of [390, 440, 1440]) {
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
        [base + "/threads/coord"]: response(coord, events),
        [base + "/threads/" + worker.thread]: response(worker, []),
      });
      await page.goto(workspace);
      const pane = page.locator(".pane-main");
      const row = pane.locator('[data-seq="5672"]');
      const bubble = row.locator(".msg-bubble");
      const footer = row.locator(".msg-footer");
      const reply = footer.getByRole("button", { name: "返信", exact: true });
      await expect(reply).toBeVisible();
      await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
      const [body, meta, line] = await Promise.all([
        bubble.boundingBox(),
        footer.boundingBox(),
        row.locator(".msg").boundingBox(),
      ]);
      if (width < 760) {
        expect(meta!.y).toBeGreaterThanOrEqual(body!.y + body!.height);
        expect(body!.width).toBeGreaterThan(line!.width - 2);
      } else {
        expect(meta!.x).toBeGreaterThan(body!.x + body!.width);
      }
      // The thread's title and its state share one line under the answer.
      const status = pane.locator(".answer-status");
      const link = status.getByRole("button", { name: title });
      const badge = status.getByText("確認待ち", { exact: true });
      await expect(link).toBeVisible();
      await expect(badge).toBeVisible();
      const [linkBox, badgeBox] = await Promise.all([link.boundingBox(), badge.boundingBox()]);
      expect(Math.abs(middle(linkBox!) - middle(badgeBox!))).toBeLessThan(2);
      expect(linkBox!.x + linkBox!.width).toBeLessThanOrEqual(badgeBox!.x);
      if (width < 760)
        expect(await link.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      expect(errors).toEqual([]);
      pictures.push((await page.screenshot()).toString("base64"));
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 2302, height: 844 } });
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
