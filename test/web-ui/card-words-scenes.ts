// The person's own words on a question card, for verify-shot.ts at desktop and phone widths.
// First row: the coordinator's pane with a thread's open question whose words field is filled,
// and an earlier question answered in words alone (its note reads 自由記述, the words quoted below).
// Second row: the same open question in the decision queue, with the words field under its options.
import { expect, type Browser } from "@playwright/test";
import type { Card, Decision, DecisionsResponse } from "../../src/project/types.ts";
import {
  at,
  base,
  event,
  origin,
  project,
  response,
  serveWorkspace,
  staticHash,
  thread,
} from "./shot-fixture.ts";

const workerId = "t-0c5308aa";
const secure = origin.replace("http:", "https:");
const words = "どちらでもなく、まず原因を調べてから決めたい。調査の結果を見て選び直します。";

function card(seq: number, question: string, answered: Card["answered"] = null): Card {
  return {
    card: `c-${seq}`,
    seq,
    thread: workerId,
    question,
    options: [
      {
        label: "設定で切り替える",
        consequence: "既定は今の表示のまま、設定画面に切り替えを足します。",
      },
      { label: "常に新しい表示", consequence: "古い表示を消し、新しい表示だけにします。" },
    ],
    recommended: 0,
    cardSha256: "hash-" + seq,
    origin: "agent",
    about: null,
    irreversible: false,
    proceeding: answered === null,
    tainted: false,
    answered,
    withdrawn: null,
  };
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const open = card(50, "一覧の表示をどう切り替えますか。基準は、今の使い方を壊さないことです。");
  const earlier = card(45, "古い表示の利用者に知らせますか", {
    option: null,
    label: null,
    text: "知らせなくてよい。次の版の案内にまとめて書く。",
    seq: 47,
    at,
  });
  const worker = { ...thread(workerId, "一覧の表示の切り替え", "idle"), cards: [earlier, open] };
  const coord = thread("coord", "調整役", "idle");
  const events = [
    event(20, "message", { origin: "human", text: "一覧の表示を新しくしたい" }),
    event(30, "reply", { text: `${workerId} で進めています。カードで方針を伺いました。` }),
  ];
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const ask: Decision = {
    kind: "ask",
    id: open.card,
    thread: workerId,
    title: worker.title,
    reason: open.question,
    card: open,
  };
  const counts = { total: 1, ask: 1, stop: 0, delivery: 0 };
  const responses = {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/policy"]: {
      spawnPolicy: "gate-tainted",
      autonomousSpawnLimit: 8,
      delivery: { mode: "manual" },
      coordinatorTurns: 10,
    },
    [base + "/decisions"]: { items: [ask], counts, cursor: 1 } satisfies DecisionsResponse,
    [base + "/decisions/summary"]: { counts, cursor: 1 },
    [base + "/inbox"]: {
      threads: [coord, worker],
      hub: service,
      replies: [],
      coordinator: { agent: "claude", model: null, effort: null },
    },
    [base + "/threads/coord"]: response(coord, events),
    [base + "/threads/" + workerId]: response(worker, []),
  };
  const pictures: string[] = [];
  for (const screen of ["conversation", "decisions"] as const)
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
      try {
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await serveWorkspace(page, responses, secure);
        const home = secure + "/#/p/" + project;
        if (screen === "conversation") {
          await page.goto(home);
          const main = page.locator(".pane-main");
          const question = main.locator('[data-card="c-50"]');
          await expect(question).toBeVisible();
          const answered = main.locator('[data-card="c-45"]');
          await expect(answered).toContainText("回答済み　自由記述");
          await expect(answered.getByLabel("あなたの自由記述")).toContainText("次の版の案内");
          const field = question.getByRole("textbox", { name: "自由記述（任意）" });
          await field.fill(words);
          await expect(question.getByRole("button", { name: "文だけで答える" })).toBeEnabled();
          await question.scrollIntoViewIfNeeded();
        } else {
          await page.goto(home + "/decisions");
          const field = page.getByRole("textbox", { name: "自由記述（任意）" });
          await expect(field).toBeVisible();
          await field.fill(words);
          await expect(page.getByRole("button", { name: "文だけで答える" })).toBeEnabled();
          await field.scrollIntoViewIfNeeded();
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        expect(errors).toEqual([]);
        pictures.push((await page.screenshot()).toString("base64"));
      } finally {
        await page.close();
      }
    }
  const sheet = await browser.newPage({ viewport: { width: 1846, height: 1704 } });
  try {
    await sheet.setContent(
      "<style>body{display:grid;grid-template-columns:auto auto;gap:16px;margin:0;" +
        "background:#555;justify-content:start}</style>" +
        pictures.map((data) => '<img src="data:image/png;base64,' + data + '">').join(""),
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
