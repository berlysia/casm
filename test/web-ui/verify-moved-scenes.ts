// The coordinator's conversation when a check failed because the branch moved while it ran.
// Fixture data only; whoever runs it owns the browser and decides where the PNG goes.
import { expect, type Browser, type Page } from "@playwright/test";
import {
  base,
  event,
  openStatusRuns,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";
import { expectRowFits } from "./status-row-fit.ts";

const id = "t-5e7a90c1";
const title = "検索結果の選択色を見やすくする";
const moved =
  "検査中に作業枝が進みました（開始 f922255 → 終了 71a59a9）。最新の作業枝は改めて検査します";
export const widths = [1440, 390] as const;

export async function showMovedCheck(page: Page) {
  const coord = thread("coord", "調整役", "idle");
  const worker = thread(id, title, "review_ready");
  const service = { running: true, generation: "a", updateAvailable: false };
  const events = [
    event(1, "message", { origin: "human", text: "選択色を見やすくしてください。" }),
    event(2, "verify.started", { origin: "hub", about: id, commit: "f922255".padEnd(40, "0") }),
    event(3, "verify.finished", {
      origin: "hub",
      about: id,
      started: 2,
      ok: false,
      exitCode: 0,
      reason: moved,
      movedTo: "71a59a9".padEnd(40, "0"),
    }),
    event(4, "verify.started", { origin: "hub", about: id, commit: "71a59a9".padEnd(40, "0") }),
    event(5, "verify.finished", { origin: "hub", about: id, started: 4, ok: true, exitCode: 0 }),
  ];
  await serveWorkspace(page, {
    "/api/system": { staticHash, web: service, hub: service },
    "/api/models": { agents: [] },
    [base + "/diagnostics"]: null,
    [base + "/files"]: { files: [] },
    [base + "/memory"]: { topics: [] },
    [base + "/decisions/summary"]: { counts: { total: 0, ask: 0, stop: 0, delivery: 0 } },
    [base + "/inbox"]: {
      threads: [coord, worker],
      hub: service,
      replies: [],
      coordinator: { agent: "codex", model: null, effort: null },
    },
    [base + "/threads/coord"]: response(coord, events),
    [base + "/threads/" + id]: response(worker, []),
  });
  await page.goto(workspace);
  const pane = page.locator(".pane-main");
  await openStatusRuns(pane);
  await expect(pane.getByText(title + " の検査 失敗（exit 0）: 検査中に作業ブランチが更新されました")).toBeVisible();
  await expect(pane.getByText(title + " の検査 通過")).toBeVisible();
  // The long reason wraps beside the time; the title stays whole.
  const failed = pane.locator(".sys-divider", { hasText: "検査中に作業ブランチが更新されました" });
  await expectRowFits(failed, title);
}

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const figures: string[] = [];
  for (const width of widths) {
    const page = await browser.newPage({
      viewport: { width, height: 844 },
      locale: "ja-JP",
      colorScheme: "light",
    });
    try {
      await showMovedCheck(page);
      const png = await page.screenshot({ animations: "disabled" });
      figures.push(
        `<figure><figcaption>調整役の会話　${width}px　検査中に作業ブランチが更新された場合の失敗と再検査</figcaption><img src="data:image/png;base64,${png.toString("base64")}"></figure>`,
      );
    } finally {
      await page.close();
    }
  }
  const sheet = await browser.newPage({ viewport: { width: 1878, height: 900 } });
  try {
    await sheet.setContent(`<!doctype html><style>
      body {display:grid;grid-template-columns:1440px 390px;gap:16px;margin:16px;background:#555}
      figure {margin:0} figcaption {color:white;font:600 14px sans-serif;margin-bottom:4px} img {display:block}
    </style>${figures.join("")}`);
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
