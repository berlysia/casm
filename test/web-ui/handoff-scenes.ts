import { expect, type Browser } from "@playwright/test";
import { diagnoseProject } from "../../src/project/diagnostics.ts";
import {
  at,
  base,
  event,
  project,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

export async function sceneSheet(browser: Browser): Promise<Buffer> {
  const coord = thread("coord", "調整役", "idle");
  const target = thread("t-fade1e85", "設計案の比較レビューを完了", "done");
  const source = {
    ...thread("t-00983d40", "設計案の比較レビュー", "done"),
    handedTo: target.thread,
  };
  const threads = [coord, source, target];
  const events = [
    event(1, "thread.created", { thread: source.thread, origin: "hub", title: source.title }),
    event(2, "thread.handoff", { thread: source.thread, from: "coord", to: target.thread }),
    event(3, "thread.closed", {
      thread: source.thread,
      from: "coord",
      handedTo: target.thread,
      reason: "比較結果を受け取りました",
    }),
  ];
  const service = { running: true, generation: "a", gitHead: null, updateAvailable: false };
  const diagnostics = diagnoseProject(
    {
      schemaVersion: 1,
      name: project,
      repo: "/demo",
      createdAt: at,
      coordinator: "codex",
      agents: ["codex"],
      autonomy: { coordinatorTurns: 4, threadSendsPerDay: 10 },
    },
    events,
    threads,
    { running: true, ssh: null, activeCount: 0, maxConcurrent: 3, activeWorkers: [] },
  );
  const pictures: string[] = [];
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, locale: "ja-JP" });
    try {
      await serveWorkspace(page, {
        "/api/system": { staticHash, web: service, hub: service },
        "/api/models": { agents: [] },
        [base + "/diagnostics"]: diagnostics,
        [base + "/files"]: { files: [] },
        [base + "/memory"]: { topics: [] },
        [base + "/decisions/summary"]: { counts: { total: 0, ask: 0, stop: 0, delivery: 0 } },
        [base + "/inbox"]: {
          threads,
          hub: service,
          replies: [],
          coordinator: { agent: "codex", model: null, effort: null },
        },
        [base + "/threads/coord"]: response(coord, []),
        [base + "/threads/" + source.thread]: response(source, events),
      });
      await page.goto(workspace + "/t/" + source.thread);
      const pane = page.locator(".pane-sub");
      await expect(pane.getByText(/引き継ぎ済み → t-fade1e85/)).toBeInViewport();
      if (width === 1440)
        await expect(
          page.locator(".pane-list").getByText(/引き継ぎ済み → t-fade1e85/),
        ).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      pictures.push((await page.screenshot()).toString("base64"));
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
