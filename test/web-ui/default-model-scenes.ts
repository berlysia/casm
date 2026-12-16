// Pictures for verify-shot.ts, at desktop and phone widths: with no model chosen, the coordinator
// badge and the thread list name the model and effort the CLI runs (codex names its default; a
// claude session names the model it ran), and say only "既定のモデル" when nothing names it.
import { expect, type Browser, type Page } from "@playwright/test";
import type { ThreadView } from "../../src/project/types.ts";
import type { ModelsResponse } from "../../src/project/web/types.ts";
import { base, response, serveWorkspace, staticHash, thread, workspace } from "./shot-fixture.ts";

const efforts = ["low", "medium", "high", "xhigh", "max"];
const known: ModelsResponse = {
  agents: [
    {
      agent: "claude",
      models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
      efforts,
      default: { model: null, effort: null },
    },
    {
      agent: "codex",
      models: [
        { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", effort: "medium" },
        { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", effort: "low" },
      ],
      efforts,
      default: { model: "gpt-6.3-astra", effort: "medium" },
    },
    { agent: "agy", models: [], efforts: [], default: { model: null, effort: null } },
  ],
};
const unknown: ModelsResponse = {
  agents: known.agents.map((a) => ({ ...a, models: [], default: { model: null, effort: null } })),
};

function threads(ran: boolean): ThreadView[] {
  return [
    thread("coord", "調整役", "idle"),
    {
      ...thread("t-0be1d0c3", "既定のモデルで動いた claude のスレッド", "working"),
      agent: "claude",
      ...(ran && { ranModel: "claude-opus-5-5" }),
    },
    {
      ...thread("t-1a2b3c4d", "モデルだけ選んだ codex のスレッド", "review_ready"),
      model: "gpt-6.2-sol",
    },
    { ...thread("t-5e6f7a8b", "既定の名前が分からない agy のスレッド", "done"), agent: "agy" },
  ];
}

async function open(browser: Browser, width: number, models: ModelsResponse): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
  const list = threads(models === known);
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const counts = { total: 0, ask: 0, stop: 0, delivery: 0 };
  await serveWorkspace(page, {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": models,
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/decisions/summary"]: { counts, cursor: 0 },
    [base + "/inbox"]: {
      threads: list,
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    ...Object.fromEntries(list.map((t) => [base + "/threads/" + t.thread, response(t, [])])),
  });
  await page.goto(workspace);
  return page;
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const pictures: string[] = [];
  for (const [models, coordinator, rows] of [
    [
      known,
      ["codex · 既定（GPT-6.3-Astra・medium）"],
      ["claude · 既定（Claude Opus 5.5）", "codex · gpt-6.2-sol", "agy · 既定のモデル"],
    ],
    [
      unknown,
      ["codex · 既定のモデル", "effort 既定"],
      ["claude · 既定のモデル", "codex · gpt-6.2-sol", "agy · 既定のモデル"],
    ],
  ] as const) {
    for (const width of [1440, 390]) {
      const page = await open(browser, width, models);
      try {
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const head = page
          .getByRole("region", { name: "調整役との会話" })
          .locator(".coord-model > summary");
        for (const text of coordinator) await expect(head).toContainText(text);
        if (models === known) await expect(head).not.toContainText("effort");
        const area = page.locator(".pane-main .pane-head");
        pictures.push((await area.screenshot()).toString("base64"));
        if (width < 760) await page.locator(".ws-tab-list").click();
        for (const [i, text] of rows.entries()) {
          const id = threads(false)[i + 1]!.thread;
          await expect(page.locator(".thread-row-meta", { hasText: id })).toContainText(text);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        expect(errors).toEqual([]);
        pictures.push((await page.locator(".pane-list").screenshot()).toString("base64"));
      } finally {
        await page.close();
      }
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1600, height: 844 } });
  try {
    await sheet.setContent(
      "<style>body{display:flex;flex-wrap:wrap;align-items:flex-start;gap:16px;margin:0;" +
        "background:#555}</style>" +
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
