// A thread's own question taken back with ask.withdraw, for verify-shot.ts at desktop and phone
// widths. The first row is the coordinator's pane: the thread's card closes with its note, no
// question waits, and the withdrawal reads with the thread's name. The second row is the
// thread's own conversation, where the withdrawal and its reason follow the card.
import { expect, type Browser, type Page } from "@playwright/test";
import type { Card, Event } from "../../src/project/types.ts";
import {
  at,
  base,
  event,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

const workerId = "t-a7990001";
const title = "推奨どおりの答えを担当に伝える";
const reason = "選択肢と合わない方針が別の経路で届き、答えが要らなくなったため";

const card: Card = {
  card: "c-50",
  seq: 50,
  thread: workerId,
  question: "催促の行に、答えを待っているカードの番号も載せますか",
  options: [
    { label: "番号を載せる", consequence: "催促からカードへ移動できます。" },
    { label: "載せない", consequence: "催促の行が短くなります。" },
  ],
  recommended: 0,
  cardSha256: "hash-50",
  origin: "agent",
  about: null,
  irreversible: false,
  proceeding: false,
  tainted: false,
  answered: null,
  withdrawn: 53,
};

export function withdrawnEvents(): Event[] {
  return [
    event(50, "ask", {
      thread: workerId,
      question: card.question,
      options: card.options,
      recommended: 0,
      irreversible: false,
    }),
    event(51, "post", { thread: workerId, text: "推奨の「番号を載せる」で進めています。" }),
    event(53, "card.withdrawn", { thread: workerId, card: card.card, reason }),
  ];
}

async function shoot(browser: Browser, width: number, path: string): Promise<Buffer> {
  const coord = thread("coord", "調整役", "idle");
  const worker = { ...thread(workerId, title, "working"), cards: [card] };
  const events = withdrawnEvents();
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 0, ask: 0, stop: 0, delivery: 0 };
  const page: Page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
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
        coordinator: { agent: "claude", model: null, effort: null },
      },
      [base + "/threads/coord"]: response(coord, [
        event(40, "message", { origin: "human", text: "催促の行を直して", at }),
      ]),
      [base + "/threads/" + workerId]: response(worker, events),
    });
    await page.goto(workspace + path);
    const closed = page.locator('[data-card="c-50"]').last();
    await expect(closed).toBeVisible();
    await expect(closed).toContainText("取り下げ");
    if (path) await expect(page.getByText("質問 c-50 を取り下げました").last()).toBeVisible();
    await closed.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    expect(errors).toEqual([]);
    return await page.screenshot();
  } finally {
    await page.close();
  }
}

// Coordinator pane then the thread's conversation, each at 1440 and 390.
export async function scenePictures(browser: Browser): Promise<[string, Buffer][]> {
  const pictures: [string, Buffer][] = [];
  for (const [name, path] of [
    ["coordinator", ""],
    ["thread", "/t/" + workerId],
  ] as const)
    for (const width of [1440, 390])
      pictures.push([`${name}-${width}`, await shoot(browser, width, path)]);
  return pictures;
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const pictures = await scenePictures(browser);
  const sheet = await browser.newPage({ viewport: { width: 1846, height: 1704 } });
  try {
    await sheet.setContent(
      "<style>body{display:grid;grid-template-columns:auto auto;gap:16px;margin:0;" +
        "background:#555;justify-content:start}</style>" +
        pictures
          .map(([, data]) => '<img src="data:image/png;base64,' + data.toString("base64") + '">')
          .join(""),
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
