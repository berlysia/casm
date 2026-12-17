// CASM_TEST_CHROMIUM: included in the worktree host check (docs/verify-ui.md).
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

const words = "更新処理を確認しました。";
const worker = thread("t-00000001", "更新処理の確認", "working");
const coord = thread("coord", "調整役", "working");

for (const width of [1440, 390])
  for (const view of [coord, worker]) {
    const main = view === coord;
    test(`words outside a reply never flash in the ${main ? "coordinator" : "thread"} pane at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const path = base + "/threads/" + view.thread;
      const brief = event(1, "message", {
        origin: "human",
        thread: view.thread,
        text: "更新と再起動の動作を確認してください。",
      });
      const system = { running: true, generation: "A", gitHead: null, updateAvailable: false };
      const responses: Record<string, unknown> = {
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
        [path]: response(view, [brief]),
        "/api/system": { staticHash, web: system, hub: system },
      };
      await serveWorkspace(page, responses);
      let finished = false;
      await page.route("**/live", (route) =>
        route.fulfill({
          contentType: "text/event-stream",
          body:
            finished && route.request().url().includes(path)
              ? 'event: live\ndata: {"running":false,"steps":[],"text":""}\n\nevent: done\ndata: {}\n\n'
              : "retry: 500\n\nevent: live\ndata: " +
                JSON.stringify({ ...live, running: true }) +
                "\n\n",
        }),
      );
      // Notes every moment the words are on screen, however short.
      await page.addInitScript((text) => {
        const seen = () =>
          [...document.querySelectorAll("strong, p, .msg-bubble")].some(
            (el) => el.textContent?.includes(text) && el.checkVisibility(),
          );
        new MutationObserver(() => {
          if (seen()) document.documentElement.dataset.flashed = "true";
        }).observe(document, { childList: true, subtree: true, characterData: true });
      }, words);
      const flashed = () => page.evaluate(() => document.documentElement.dataset.flashed ?? "");

      await page.goto(workspace + (main ? "" : "/t/" + view.thread));
      const pane = page.locator(main ? ".pane-main" : ".pane-sub");
      const log = pane.locator(".working-panel");
      await expect(pane.locator(".working-now")).not.toBeEmpty();
      await pane.locator(".working-toggle").click();
      await expect(log.getByText("再起動の条件を確認する")).toBeInViewport();
      await expect(log.getByText("git status --short")).toBeInViewport();
      await expect(pane.getByText(words)).toHaveCount(0);

      // The turn ends without a reply: the strip goes and the folded line arrives, to stay.
      responses[path] = {
        ...response({ ...view, state: "idle" }, [
          brief,
          event(2, "turn.finished", { origin: "hub", thread: view.thread, turn: 1 }),
        ]),
        asides: { 2: message },
      };
      finished = true;
      const note = pane.locator('[data-seq="2"] details');
      await expect(note.locator("summary")).toContainText("返信ではない発言");
      await expect(pane.locator(".working")).toHaveCount(0);
      expect(await flashed()).toBe("");
      const again = page.waitForResponse((r) => new URL(r.url()).pathname === path);
      await page.getByRole("button", { name: "最新状態を再取得", exact: true }).click();
      await again;
      await expect(note).toHaveCount(1);
      expect(await flashed()).toBe("");
      await note.locator("summary").click();
      await expect(note.locator("strong")).toHaveText(words);
      await expect(note.locator("strong")).toBeVisible();
    });
  }
