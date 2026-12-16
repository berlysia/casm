import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { codex as codexAdapter } from "../src/adapters/codex.ts";
import { claude as claudeAdapter } from "../src/adapters/claude.ts";
import { HANDOFF_PROMPT } from "../src/project/compact.ts";
import { say } from "../src/project/human.ts";
import { runHub } from "../src/project/hub.ts";
import { inboxText } from "../src/project/render.ts";
import { projectPath, readEvents } from "../src/project/store.ts";
import { allThreads, newThread, threadView } from "../src/project/thread.ts";
import { human, hubOnce, projectBox, settle } from "./project-helpers.ts";

const line = (value: object): string => `@casm ${JSON.stringify(value)}`;
const kinds = (box: ReturnType<typeof projectBox>, kind: string) =>
  readEvents(box.dir, "demo").filter((e) => e.kind === kind);
const usage = (input: number) =>
  JSON.stringify([
    {
      type: "assistant",
      message: {
        content: [],
        usage: {
          input_tokens: input,
          cache_read_input_tokens: 50,
          cache_creation_input_tokens: 10,
        },
      },
    },
  ]);
function configure(box: ReturnType<typeof projectBox>, patch: Record<string, unknown>): void {
  const path = join(projectPath(box.dir, "demo"), "project.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...patch }));
}
async function cycle(
  box: ReturnType<typeof projectBox>,
  env: NodeJS.ProcessEnv = box.env,
): Promise<void> {
  await runHub(box.dir, env, hubOnce);
  await settle(box.dir);
}
const prompts = (box: ReturnType<typeof projectBox>): string[] =>
  box.logs().map((log) => log.args.at(-1)!);

test("adapters report the context size", () => {
  const claude = claudeAdapter.parse(
    [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [],
          usage: { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 3 },
        },
      }),
      JSON.stringify({
        type: "result",
        session_id: "11111111-1111-4111-8111-111111111111",
        result: "ok",
        is_error: false,
      }),
    ].join("\n"),
    0,
  );
  assert.deepEqual(claude.usage, { contextTokens: 123 });
  const codex = codexAdapter.parse(
    [
      JSON.stringify({ type: "thread.started", thread_id: "11111111-1111-4111-8111-111111111111" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 4567 } }),
    ].join("\n"),
    0,
  );
  // codex sums input over the session, so it reports none (compact goes by turns).
  assert.equal(codex.usage, undefined);
});

test("a long coordinator hands off and restarts from the digest", async () => {
  const box = projectBox({ FAKE_EVENTS: usage(100) }, { coordinator: "claude" });
  try {
    configure(box, { compact: { contextTokens: 150 } });
    box.setResult(line({ kind: "reply", text: "はい" }));
    say(box.dir, "demo", "こんにちは", {}, human, false);
    await cycle(box);
    const first = threadView(box.dir, "demo", "coord");
    assert.deepEqual(kinds(box, "turn.finished").at(-1)!.usage, { contextTokens: 160 });
    // Over the threshold: the next sweep asks for the handoff and nothing else.
    box.setResult(line({ kind: "handoff", text: "PR の確認待ち" }));
    await cycle(box);
    assert.equal(kinds(box, "compact.started")[0]!.casmId, first.casmId);
    assert.equal(prompts(box).at(-1), HANDOFF_PROMPT);
    // Said during the compact: held for the new session.
    say(box.dir, "demo", "その後どう？", {}, human, false);
    box.setResult("ok");
    await cycle(box, { ...box.env, FAKE_EVENTS: usage(1) });
    const renewed = kinds(box, "coordinator.renewed").at(-1)!;
    assert.equal(renewed.reason, "compact");
    assert.equal(typeof renewed.handoff, "number");
    const coord = threadView(box.dir, "demo", "coord");
    assert.notEqual(coord.casmId, first.casmId);
    const body = prompts(box).at(-1)!;
    assert.match(body, /^> PR の確認待ち/m);
    assert.match(body, /その後どう？/);
    assert.equal(coord.undelivered.length, 0);
    await cycle(box, { ...box.env, FAKE_EVENTS: usage(1) });
    assert.equal(kinds(box, "coordinator.renewed").length, 1);
  } finally {
    box.cleanup();
  }
});

test("no handoff still renews; turn count also triggers; long threads are marked", async () => {
  const box = projectBox({}, { coordinator: "claude" });
  try {
    configure(box, { compact: { turns: 1 } });
    box.setResult("ok");
    const message = say(box.dir, "demo", "こんにちは", {}, human, false);
    await cycle(box);
    await cycle(box);
    await cycle(box);
    assert.equal(kinds(box, "coordinator.renewed").at(-1)!.reason, "compact-no-handoff");
    const body = prompts(box).at(-1)!;
    assert.match(body, /## 未返信の発言/);
    assert.ok(body.includes(`> #${message.seq} ${message.at} 本人 こんにちは`));
    assert.equal(kinds(box, "coordination.check").filter((e) => e.unanswered).length, 1);
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await settle(box.dir);
    const text = inboxText("demo", allThreads(box.dir, "demo"), readEvents(box.dir, "demo"), {
      compact: { turns: 1 },
    });
    assert.match(text, new RegExp(`${created.thread} .*長い`));
  } finally {
    box.cleanup();
  }
});
