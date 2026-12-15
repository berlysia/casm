// casm follow: what reaches the agent that asked, and when --once and --timeout end the wait.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { pickForCaller } from "../src/project/follow.ts";
import { append, appendEvents, readEvents } from "../src/project/store.ts";
import { allThreads } from "../src/project/thread.ts";
import { cli } from "./helpers.ts";
import { projectBox } from "./project-helpers.ts";

const cliPath = join(import.meta.dirname, "..", "src", "cli.ts");
const created = (thread: string, title: string) => ({
  kind: "thread.created",
  origin: "human" as const,
  thread,
  casmId: `00000000-0000-4000-8000-0000${thread.slice(2)}`,
  handle: `codex:casm-00000000-0000-4000-8000-0000${thread.slice(2)}`,
  title,
  agent: "codex",
  mode: "worktree",
});
const options = [
  { label: "A", consequence: "a" },
  { label: "B", consequence: "b" },
];

test("the caller hears replies, open cards, thread reports and a stopped coordinator, not the person's own words", () => {
  const box = projectBox();
  try {
    appendEvents(box.dir, "demo", () => [
      { kind: "message", origin: "human", thread: "coord", text: "頼む" },
      { kind: "reply", origin: "human", thread: "coord", text: "人の発言" },
      {
        kind: "reply",
        origin: "agent",
        thread: "coord",
        text: "引き受けた\u001b[2J",
        tainted: true,
      },
      created("t-0000000a", "ready one"),
      { kind: "post", origin: "agent", thread: "t-0000000a", text: "直した" },
      {
        kind: "report",
        origin: "hub",
        thread: "coord",
        about: "t-0000000a",
        state: "review_ready",
      },
      created("t-0000000b", "asking one"),
      {
        kind: "ask",
        origin: "agent",
        thread: "t-0000000b",
        question: "どれ",
        options,
        recommended: 1,
      },
      {
        kind: "report",
        origin: "hub",
        thread: "coord",
        about: "t-0000000b",
        state: "blocked",
        card: "c-8",
      },
      {
        kind: "ask",
        origin: "agent",
        thread: "t-0000000b",
        question: "済み",
        options,
        recommended: null,
      },
      { kind: "card.answered", origin: "human", thread: "t-0000000b", card: "c-10", option: 0 },
      { kind: "coordinator.paused", origin: "hub", thread: "coord" },
    ]);
    const events = readEvents(box.dir, "demo");
    const items = pickForCaller("demo", events, allThreads(box.dir, "demo"), 0);
    assert.deepEqual(
      items.map((item) => [item.seq, item.kind]),
      [
        [3, "reply"],
        [6, "thread"],
        [8, "card"],
        [12, "coordinator"],
      ],
    );
    const [reply, report, card] = items;
    assert.equal(reply!.kind === "reply" && reply!.tainted, true);
    // JSON keeps control characters escaped, so the line cannot redraw the caller's terminal.
    assert.ok(!JSON.stringify(reply).includes("\u001b"));
    assert.deepEqual(report?.kind === "thread" && [report.title, report.state, report.lastPost], [
      "ready one",
      "review_ready",
      "直した",
    ]);
    assert.ok(card !== undefined && card.kind === "card");
    assert.equal(card.card, "c-8");
    assert.equal(card.recommended, 2);
    assert.deepEqual(
      card.options.map((option) => option.number),
      [1, 2],
    );
    assert.equal(card.answer, "casm answer demo c-8 <number>");
    // Only what follows the cursor.
    assert.deepEqual(
      pickForCaller("demo", events, allThreads(box.dir, "demo"), 6).map((item) => item.seq),
      [8, 12],
    );
  } finally {
    box.cleanup();
  }
});

test("follow --once returns the first batch after --after and exits 0", async () => {
  const box = projectBox();
  try {
    const said = append(box.dir, "demo", {
      kind: "message",
      origin: "agent",
      thread: "coord",
      text: "頼む",
    });
    append(box.dir, "demo", { kind: "reply", origin: "agent", thread: "coord", text: "済んだ" });
    const result = await cli(box.env, ["follow", "demo", "--after", String(said.seq), "--once"]);
    assert.equal(result.code, 0, result.stderr);
    const lines = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      lines.map((line) => [line.kind, line.text]),
      [["reply", "済んだ"]],
    );
    assert.match(result.stderr, /hub が動いていない/);
  } finally {
    box.cleanup();
  }
});

test("follow --once waits for an event appended later", async () => {
  const box = projectBox({ CASM_FOLLOW_POLL_MS: "20" });
  try {
    const child = spawn(
      process.execPath,
      [cliPath, "follow", "demo", "--once", "--timeout", "20"],
      {
        env: box.env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (data: string) => (stdout += data));
    const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
    // follow announces its start seq on stderr only after taking the current tail.
    await new Promise<void>((resolve) => {
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (data: string) => {
        stderr += data;
        if (stderr.includes("casm follow:")) resolve();
      });
    });
    append(box.dir, "demo", { kind: "reply", origin: "agent", thread: "coord", text: "後から" });
    assert.equal(await exited, 0);
    assert.equal(JSON.parse(stdout.trim()).text, "後から");
  } finally {
    box.cleanup();
  }
});

test("follow --timeout prints a timeout line with the cursor and exits 10", async () => {
  const box = projectBox({ CASM_FOLLOW_POLL_MS: "20" });
  try {
    append(box.dir, "demo", { kind: "message", origin: "human", thread: "coord", text: "頼む" });
    const result = await cli(box.env, ["follow", "demo", "--once", "--timeout", "0.2"]);
    assert.equal(result.code, 10, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim()), { kind: "timeout", seq: 1 });
  } finally {
    box.cleanup();
  }
});

test("follow rejects a non-numeric --after", async () => {
  const box = projectBox();
  try {
    const result = await cli(box.env, ["follow", "demo", "--after", "x"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--after takes a seq/);
  } finally {
    box.cleanup();
  }
});
