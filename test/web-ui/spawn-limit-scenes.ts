// The same hub question for one request and a batch, each at desktop and phone widths.
import { expect, type Browser } from "@playwright/test";
import { cardsOf, decisionsOf, type DecisionPolicy } from "../../src/project/derive.ts";
import { limitQuestion } from "../../src/project/spawn-limit.ts";
import {
  base,
  event,
  origin,
  project,
  response,
  serveWorkspace,
  staticHash,
  thread,
} from "./shot-fixture.ts";

const policy: DecisionPolicy = {
  spawnPolicy: "auto",
  autonomousSpawnLimit: 12,
  delivery: { mode: "manual" },
  coordinatorTurns: 10,
};

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const secure = origin.replace("http:", "https:");
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const pictures: string[] = [];
  const titles = ["通知の重複を調べる", "一覧の表示を直す", "変更後の動きを点検する"];
  for (const count of [1, 3]) {
    const batch = titles.slice(0, count).map((title, index) => ({
      request: event(index + 1, "thread.requested", { title }),
      agent: index === 1 ? "claude" : "codex",
    }));
    const events = [
      ...batch.map(({ request }) => request),
      event(10, "ask", limitQuestion(batch, policy.autonomousSpawnLimit)),
    ];
    const coord = {
      ...thread("coord", "調整役", "blocked"),
      cards: [...cardsOf(events).values()],
    };
    const decisions = decisionsOf(events, [coord], policy);
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
      try {
        await serveWorkspace(
          page,
          {
            "/api/system": { staticHash, web: service, hub: service },
            "/api/models": { agents: [] },
            [base + "/policy"]: policy,
            [base + "/diagnostics"]: null,
            [base + "/files"]: { files: [] },
            [base + "/memory"]: { topics: [] },
            [base + "/decisions"]: decisions,
            [base + "/decisions/summary"]: { counts: decisions.counts, cursor: decisions.cursor },
            [base + "/inbox"]: {
              threads: [coord],
              hub: service,
              replies: [],
              coordinator: { agent: "claude", model: null, effort: null },
            },
            [base + "/threads/coord"]: response(coord, events),
          },
          secure,
        );
        await page.goto(secure + "/#/p/" + project + "/decisions");
        const question = page.locator(".decision-question");
        await expect(question).toContainText("あと 12 件まで");
        for (const title of titles.slice(0, count)) await expect(question).toContainText(title);
        await expect(page.getByRole("button", { name: "立てる", exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "立てない", exact: true })).toBeVisible();
        await page.locator(".decision-list li").first().scrollIntoViewIfNeeded();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        pictures.push((await page.screenshot()).toString("base64"));
      } finally {
        await page.close();
      }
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
