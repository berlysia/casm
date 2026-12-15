import { expect, test } from "./fixtures.ts";
import { parseLiveOutput } from "../../src/project/web/live.ts";
import {
  base,
  event,
  response,
  serveWorkspace,
  staticHash,
  thread,
  workspace,
} from "./shot-fixture.ts";

test.use({ baseURL: undefined });

const message = "**更新処理を確認しました。** 次に再起動の動作を確認します。";
const post = `@casm ${JSON.stringify({ kind: "post", text: message })}`;
const live = parseLiveOutput(
  "codex",
  [
    { id: "reason", type: "reasoning", text: "再起動の条件を確認する" },
    { id: "cmd", type: "command_execution", command: "git status --short" },
    { id: "message", type: "agent_message", text: `${message}\n${post}` },
  ]
    .map((item) => JSON.stringify({ type: "item.completed", item }))
    .join("\n"),
);

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  test(`live messages and work log stay separate at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const coord = thread("coord", "調整役", "idle");
    const worker = thread("t-00000001", "更新処理の確認", "working");
    const path = base + "/threads/" + worker.thread;
    const brief = event(1, "message", {
      origin: "human",
      thread: worker.thread,
      text: "更新と再起動の動作を確認してください。",
    });
    const system = { running: true, generation: "A", gitHead: null, updateAvailable: false };
    const responses = {
      [base + "/inbox"]: {
        hub: { running: true },
        threads: [coord, worker],
        replies: [],
        coordinator: { agent: "codex", model: null, effort: null },
      },
      [base + "/diagnostics"]: null,
      [base + "/memory"]: { topics: [] },
      [base + "/files"]: { files: [] },
      [base + "/decisions/summary"]: {
        counts: { total: 0, stop: 0, ask: 0, delivery: 0 },
        cursor: 1,
      },
      [base + "/threads/coord"]: response(coord, []),
      [path]: response(worker, [brief]),
      "/api/system": { staticHash, web: system, hub: system },
    };
    await serveWorkspace(page, responses);
    let finished = false;
    await page.route("**" + path + "/live", (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: finished
          ? 'event: live\ndata: {"running":false,"steps":[],"text":""}\n\nevent: done\ndata: {}\n\n'
          : "retry: 500\n\nevent: live\ndata: " +
            JSON.stringify({ ...live, running: true }) +
            "\n\n",
      }),
    );
    await page.goto(workspace + "/t/" + worker.thread);
    const pane = page.locator(".pane-sub");
    const bubble = pane.locator(".chat-scroll .live-progress");
    const log = pane.locator(".working-panel");
    const rendered = pane.getByText("更新処理を確認しました。", { exact: true });
    await expect(bubble).toBeVisible();
    await expect(bubble.getByText("作業中の発言")).toBeVisible();
    await expect(bubble.locator("strong")).toHaveText("更新処理を確認しました。");
    await expect(pane.locator(".working .live-progress")).toHaveCount(0);
    await expect(pane.getByText("@casm", { exact: false })).toHaveCount(0);
    await expect(rendered).toHaveCount(1);
    await pane.locator(".working-toggle").click();
    await expect(log.getByText("再起動の条件を確認する")).toBeInViewport();
    await expect(log.getByText("git status --short")).toBeInViewport();
    await expect(bubble).toBeInViewport();
    if (process.env.CASM_LIVE_SHOTS === "1") {
      await page.screenshot({ path: `shots/live-thread-${width}.png`, animations: "disabled" });
    }

    const recorded = response({ ...worker, state: "idle" }, [
      brief,
      event(2, "post", { thread: worker.thread, text: message }),
    ]);
    let releaseResponse!: () => void;
    const pending = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    await page.route(`**${path}*`, async (route) => {
      if (new URL(route.request().url()).pathname !== path) return route.fallback();
      await pending;
      await route.fulfill({ json: recorded });
    });
    const refresh = page.waitForRequest((request) => new URL(request.url()).pathname === path);
    finished = true;
    try {
      await refresh;
      await expect(bubble).toBeVisible();
    } finally {
      releaseResponse();
    }
    await expect(bubble).toHaveCount(0);
    await expect(log).toHaveCount(0);
    await expect(rendered).toHaveCount(1);
  });
}
