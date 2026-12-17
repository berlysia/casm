// The decision queue before and after opening a task. No real messages are sent.
import { expect, type Browser } from "@playwright/test";
import type { Decision } from "../../src/project/types.ts";
import { ask } from "./decision-shots-scenes.ts";
import { base, response, serveWorkspace, staticHash, thread, workspace } from "./shot-fixture.ts";

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = thread("coord", "調整役", "idle");
  const humanWork = {
    start: 42,
    seq: 42,
    task: "端末で検証を実行してください。",
    steps: "README の「端末での動作確認」にある手順 1〜3 を実行します。",
    result: "成功したか、失敗した場合はどの手順で止まったかを書いてください。",
  };
  const title = "端末での起動を確認する";
  const view = { ...thread("t-0123abcd", title, "blocked"), waitFor: "human", humanWork };
  const item: Decision = {
    id: "work:" + view.thread + ":42",
    kind: "stop",
    stage: "human_work",
    thread: view.thread,
    title,
    reason: humanWork.task,
    humanWork,
  };
  const counts = { total: 2, ask: 1, delivery: 0, stop: 1 };
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const pictures: string[] = [];
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
    try {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const decisions = { items: [ask, item], counts, cursor: 42 };
      await serveWorkspace(page, {
        "/api/system": { staticHash, web: service, hub: service },
        "/api/models": { agents: [] },
        [base + "/inbox"]: {
          threads: [coord, view],
          hub: service,
          replies: [],
          coordinator: { agent: "codex", model: null, effort: null },
        },
        [base + "/threads/coord"]: response(coord, []),
        [base + "/diagnostics"]: null,
        [base + "/files"]: { files: [] },
        [base + "/memory"]: { topics: [] },
        [base + "/decisions"]: decisions,
        [base + "/decisions/summary"]: { counts, cursor: 42 },
      });
      await page.goto(workspace + "/decisions");
      const row = page.getByRole("button", { name: /あなたの作業待ち/ });
      await expect(row).toHaveAttribute("aria-expanded", "false");
      await row.scrollIntoViewIfNeeded();
      pictures.push((await page.screenshot()).toString("base64"));
      await row.click();
      await expect(row).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByText(humanWork.steps, { exact: false })).toBeVisible();
      const submit = page.getByRole("button", { name: "結果を担当に送る" });
      await expect(submit).toBeDisabled();
      await page.getByRole("textbox", { name: /作業結果/ }).fill("手順 3 まで成功しました。");
      await expect(submit).toBeEnabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      pictures.push((await page.screenshot()).toString("base64"));
      let sent: unknown;
      await page.route("**" + base + "/threads/" + view.thread + "/send", (route) => {
        sent = route.request().postDataJSON();
        decisions.items = [ask];
        decisions.counts = { ...counts, total: 1, stop: 0 };
        decisions.cursor++;
        return route.fulfill({ json: { seq: 43 } });
      });
      await submit.click();
      await expect(row).toHaveCount(0);
      expect(sent).toEqual({ text: "手順 3 まで成功しました。", workResult: 42 });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1846, height: 1704 } });
  try {
    await sheet.setContent(
      "<style>body{display:grid;grid-template-columns:1440px 390px;gap:16px;margin:0;background:#555}</style>" +
        [0, 2, 1, 3].map((i) => '<img src="data:image/png;base64,' + pictures[i] + '">').join(""),
    );
    await sheet.locator("img").evaluateAll((images) =>
      Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
    );
    return await sheet.screenshot();
  } finally {
    await sheet.close();
  }
}
