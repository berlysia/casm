import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxJson, inboxText, threadEvents, threadListText } from "../src/project/render.ts";
import { appendEvents, readEvents } from "../src/project/store.ts";
import { allThreads } from "../src/project/thread.ts";
import { cli } from "./helpers.ts";
import { projectBox } from "./project-helpers.ts";

const created = (thread: string, title: string) => ({
  kind: "thread.created",
  origin: "human" as const,
  thread,
  casmId: `00000000-0000-4000-8000-0000${thread.slice(2)}`,
  handle: `codex:casm-00000000-0000-4000-8000-0000${thread.slice(2)}`,
  title,
  agent: "codex",
});
function seed(box: ReturnType<typeof projectBox>): void {
  appendEvents(box.dir, "demo", () => [
    created("t-0000000a", "done one"),
    { kind: "thread.closed", origin: "human", thread: "t-0000000a" },
    created("t-0000000b", "ready one"),
    { kind: "thread.failed", origin: "hub", thread: "t-0000000b", reason: "x" },
    created("t-0000000c", "blocked one"),
    {
      kind: "ask",
      origin: "agent",
      thread: "t-0000000c",
      question: "どれ\u001b[2J",
      options: [
        { label: "A", consequence: "a" },
        { label: "B", consequence: "b" },
      ],
      recommended: 1,
    },
    {
      kind: "protocol.rejected",
      origin: "agent",
      thread: "t-0000000c",
      reason: "not JSON",
      bytes: 9,
    },
    { kind: "reply", origin: "agent", thread: "coord", text: "一行目\n二行目" },
  ]);
}

test("inbox orders by state, numbers options from 1 and marks only the recommended one", () => {
  const box = projectBox();
  try {
    seed(box);
    const text = inboxText("demo", allThreads(box.dir, "demo"), readEvents(box.dir, "demo"));
    // Seeded threads have no casm record, so the one with a card derives as working.
    const order = ["failed", "working", "done"].map((s) => text.indexOf(`\n${s}\n`));
    assert.deepEqual(
      order,
      order.toSorted((a, b) => a - b),
    );
    assert(order.every((i) => i > 0));
    assert.match(text, /1\. A — a\n/);
    assert.match(text, /2\. B（推奨） — b/);
    assert.equal(text.includes("\u001b"), false);
    assert.match(text, /拒否 1/);
    assert.match(text, /│ 一行目\n│ 二行目/);
    const json = inboxJson(allThreads(box.dir, "demo"), readEvents(box.dir, "demo")) as {
      threads: { thread: string; rejected: number }[];
    };
    assert.equal(json.threads.find((t) => t.thread === "t-0000000c")!.rejected, 1);
  } finally {
    box.cleanup();
  }
});

test("thread read lists a thread's events in seq order", async () => {
  const box = projectBox();
  try {
    seed(box);
    const events = threadEvents(readEvents(box.dir, "demo"), "t-0000000c");
    assert.deepEqual(
      events.map((e) => e.kind),
      ["thread.created", "ask", "protocol.rejected"],
    );
    const out = await cli(box.env, ["thread", "read", "demo", "t-0000000c", "--json"]);
    assert.equal(out.code, 0, out.stderr);
    const seqs = (JSON.parse(out.stdout) as { seq: number }[]).map((e) => e.seq);
    assert.deepEqual(
      seqs,
      seqs.toSorted((a, b) => a - b),
    );
    const inbox = await cli(box.env, ["inbox", "demo"]);
    assert.equal(inbox.code, 0, inbox.stderr);
    assert.match(inbox.stdout, /^プロジェクト demo/);
  } finally {
    box.cleanup();
  }
});

test("thread list shows every thread, closed ones included, one line each in creation order", async () => {
  const box = projectBox();
  try {
    seed(box);
    const text = threadListText(allThreads(box.dir, "demo"));
    const lines = text.trimEnd().split("\n");
    assert.deepEqual(
      lines.map((l) => l.split(/\s+/)[0]),
      ["t-0000000a", "t-0000000b", "t-0000000c"],
    );
    assert.match(lines[0]!, /done\s+codex\s+done one/);
    assert.match(lines[2]!, /カード/);
    assert.equal(text.includes("\u001b"), false);
    const out = await cli(box.env, ["thread", "list", "demo", "--json"]);
    assert.equal(out.code, 0, out.stderr);
    const rows = JSON.parse(out.stdout) as { thread: string; state: string; openCards: number }[];
    assert.deepEqual(
      rows.map((r) => [r.thread, r.state, r.openCards]),
      [
        ["t-0000000a", "done", 0],
        ["t-0000000b", "failed", 0],
        ["t-0000000c", "working", 1],
      ],
    );
  } finally {
    box.cleanup();
  }
});

test("project list names each project with its thread counts", async () => {
  const box = projectBox();
  try {
    seed(box);
    const out = await cli(box.env, ["project", "list", "--json"]);
    assert.equal(out.code, 0, out.stderr);
    const rows = JSON.parse(out.stdout) as { name: string; threads: number; open: number }[];
    const demo = rows.find((r) => r.name === "demo")!;
    assert.equal(demo.threads, 3);
    assert.equal(demo.open, 2);
    const text = await cli(box.env, ["project", "list"]);
    assert.match(text.stdout, /^demo {2}スレッド 3（閉じていない 2）/m);
  } finally {
    box.cleanup();
  }
});
