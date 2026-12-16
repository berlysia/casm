import { expect, test, type Page } from "@playwright/test";
import type { Card } from "../../src/project/types.ts";
import {
  base,
  event,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

async function openConversation(page: Page, { failed = false, running = true } = {}) {
  const coord = thread("coord", "調整役", "idle");
  const worker = thread("t-00000001", "配色の確認", failed ? "failed" : "idle");
  if (failed) worker.casmId = null;
  const owner = failed ? coord : worker;
  const card: Card = {
    card: "c-2",
    seq: 2,
    thread: owner.thread,
    question: "見出しの色は？",
    options: [
      { label: "青", consequence: "海の色を使う" },
      { label: "白", consequence: "白地にする" },
    ],
    recommended: 0,
    cardSha256: "hash-2",
    origin: "agent",
    about: null,
    irreversible: false,
    proceeding: true,
    tainted: false,
    answered: null,
    withdrawn: null,
  };
  owner.cards.push(card);
  const service = { running: true, generation: "A", gitHead: null, updateAvailable: false };
  const hub = { ...service, running };
  await serveWorkspace(page, {
    "/api/system": { staticHash, web: service, hub },
    "/api/models": { agents: [] },
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/decisions/summary"]: { counts: { total: 1, ask: 1, stop: 0, delivery: 0 } },
    [base + "/inbox"]: {
      threads: [coord, worker],
      hub,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/threads/coord"]: response(coord, [event(1, "reply", { text: "配色を確認します。" })]),
    [base + "/threads/" + worker.thread]: response(
      worker,
      failed
        ? []
        : [
            event(2, "ask", { thread: worker.thread, question: card.question }),
            event(3, "post", { thread: worker.thread, text: "青で進めています。" }),
          ],
    ),
  });
  await page.goto(workspace + "/t/" + worker.thread);
}

for (const [region, recipient] of [
  ["調整役との会話", "調整役"],
  ["スレッドの会話", "スレッド"],
] as const) {
  test(`未回答の質問があっても返信で${recipient}への発言欄に移る`, async ({ page }) => {
    await openConversation(page);
    const pane = page.getByRole("region", { name: region });
    await expect(pane.locator('[data-card="c-2"] textarea')).toBeEditable();
    await pane.getByRole("button", { name: "返信", exact: true }).click();
    await expect(pane.getByRole("textbox", { name: recipient + "への発言" })).toBeFocused();
  });
}

for (const running of [true, false]) {
  test(`未回答の質問があっても${running ? "バナー" : "案内"}からやり直しを頼むと調整役への発言欄に移る`, async ({
    page,
  }) => {
    await openConversation(page, { failed: true, running });
    const main = page.getByRole("region", { name: "調整役との会話" });
    await expect(main.locator('[data-card="c-2"] textarea')).toBeEditable();
    await page.getByRole("button", { name: "調整役にやり直しを頼む" }).click();
    await expect(main.getByRole("textbox", { name: "調整役への発言" })).toBeFocused();
  });
}
