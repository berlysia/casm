import assert from "node:assert/strict";
import { test } from "node:test";
import {
  inboxJson,
  inboxText,
  threadEvents,
  threadListText,
  threadText,
} from "../src/project/render.ts";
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
  mode: "worktree",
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

test("text views omit provenance labels while the ledger retains the mark", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  appendEvents(box.dir, "demo", () => [
    created("t-0000000a", "調査"),
    { kind: "post", origin: "agent", thread: "t-0000000a", text: "報告", tainted: true },
  ]);
  const views = allThreads(box.dir, "demo");
  const events = readEvents(box.dir, "demo");
  assert.equal(views.find((v) => v.thread === "t-0000000a")?.tainted, true);
  for (const text of [inboxText("demo", views, events), threadListText(views), threadText(events)])
    assert.doesNotMatch(text, /外を読んだ/);
});

test("inbox orders by state, numbers options from 1 and marks only the recommended one", () => {
  const box = projectBox();
  try {
    seed(box);
    const text = inboxText("demo", allThreads(box.dir, "demo"), readEvents(box.dir, "demo"));
    // Seeded threads have no casm record, so the one with a card derives as working.
    const order = ["failed（失敗）", "working（作業中）", "done（完了）"].map((s) =>
      text.indexOf(`\n${s}\n`),
    );
    assert.deepEqual(
      order,
      order.toSorted((a, b) => a - b),
    );
    assert(order.every((i) => i > 0));
    assert.match(text, /1\. A — a\n/);
    assert.match(text, /2\. B（推奨） — b/);
    assert.equal(text.includes("\u001b"), false);
    assert.match(text, /拒否 1/);
    assert.match(text, /回答: casm answer demo c-\d+ <番号>/);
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
    const text = threadText(events);
    assert.match(text, /thread.created human blocked one  codex  worktree/);
    assert.match(text, /c-\d+ どれ/);
    assert.match(text, /2\. B（推奨） — b/);
    assert(!text.includes("\u001b"));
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
    assert.match(lines[0]!, /done（完了）\s+codex\s+done one/);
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

test("inbox shows commands and context for the next action", () => {
  const box = projectBox();
  try {
    const empty = allThreads(box.dir, "demo");
    const startup = inboxText("demo", empty, [], {}, { hubRunning: false });
    assert.match(startup, /hub が動いていません。別端末で casm hub run --project demo/);
    assert.match(startup, /casm say demo -- "依頼内容"/);
    assert.match(startup, /casm watch demo/);
    assert.match(threadListText(empty, "demo"), /casm say demo -- "依頼内容"/);

    seed(box);
    appendEvents(box.dir, "demo", () => [
      { kind: "message", origin: "human", thread: "coord", text: "調整して" },
    ]);
    const events = readEvents(box.dir, "demo");
    const views = allThreads(box.dir, "demo").map((view) => {
      if (view.thread === "t-0000000a")
        return { ...view, state: "review_ready" as const, branch: "review/demo" };
      if (view.thread === "t-0000000b") return { ...view, state: "paused" as const };
      if (view.thread === "t-0000000c")
        return { ...view, progress: [{ text: "確認する", status: "doing" }] };
      return view;
    });
    const text = inboxText("demo", views, events);
    assert.match(text, /未配送 1 件。配送するには casm hub run --project demo/);
    assert.match(text, /review_ready（確認待ち）/);
    assert.match(text, /ブランチ: review\/demo/);
    assert.match(text, /casm thread close demo t-0000000a --verdict adopted/);
    assert.match(text, /casm thread send demo t-0000000b -- "<発言>"/);
    assert.match(text, /\[~\] 確認する/);
    assert.match(threadListText(views), /ブランチ: review\/demo/);
  } finally {
    box.cleanup();
  }
});

test("thread read shows decisions, updates, shelf files and memory events", () => {
  const box = projectBox();
  const thread = "t-0000000c";
  try {
    seed(box);
    const [proposal] = appendEvents(box.dir, "demo", () => [
      {
        kind: "memory.proposed",
        origin: "agent",
        thread,
        topic: "notes",
        op: "append",
        text: "補足",
      },
    ]);
    const ask = readEvents(box.dir, "demo").find((event) => event.kind === "ask")!;
    appendEvents(box.dir, "demo", () => [
      {
        kind: "card.answered",
        origin: "human",
        thread,
        card: `c-${ask.seq}`,
        option: 2,
        label: "B",
      },
      { kind: "state", origin: "agent", thread, state: "review_ready", reason: "確認を依頼" },
      { kind: "post", origin: "agent", thread, text: "作業結果\n補足情報" },
      { kind: "message", origin: "human", thread, text: "確認します" },
      {
        kind: "message",
        origin: "agent",
        thread,
        vouched: true,
        from: "codex:private-id",
        text: "調査します",
      },
      {
        kind: "message",
        origin: "agent",
        thread,
        vouched: true,
        from: "claude:another-id",
        text: "提案します",
      },
      { kind: "reply", origin: "agent", thread, text: "了解" },
      { kind: "thread.failed", origin: "hub", thread, reason: "失敗の理由" },
      { kind: "file.put", origin: "agent", thread, path: `${thread}/report.txt` },
      { kind: "thread.closed", origin: "human", thread, verdict: "adopted" },
      { kind: "memory.accepted", origin: "agent", thread: "coord", proposal: proposal!.seq },
      { kind: "memory.applied", origin: "hub", topic: "notes", proposal: proposal!.seq },
      {
        kind: "memory.rejected",
        origin: "hub",
        topic: "notes",
        about: proposal!.seq,
        reason: "declined",
      },
    ]);
    const text = threadText(threadEvents(readEvents(box.dir, "demo"), thread));
    assert(text.includes(`card.answered human c-${ask.seq} 2（B）`));
    assert.match(text, /state agent review_ready（確認待ち）  確認を依頼/);
    assert.match(text, /post agent 作業結果\n  補足情報/);
    assert.match(text, /message human（本人） 確認します/);
    assert.match(text, /message agent 外部エージェント（Codex） 調査します/);
    assert.match(text, /message agent 外部エージェント（Claude Code） 提案します/);
    assert.doesNotMatch(text, /private-id|another-id/);
    assert.match(text, /reply agent 了解/);
    assert.match(text, /thread.failed hub 失敗の理由/);
    assert.match(text, /file.put agent t-0000000c\/report.txt/);
    assert.match(text, /thread.closed human adopted/);
    assert.match(text, /memory.proposed agent notes  append  補足/);
    assert.match(text, /memory.accepted agent 提案 seq \d+/);
    assert.match(text, /memory.applied hub notes  提案 seq \d+/);
    assert.match(text, /memory.rejected hub notes  提案 seq \d+  declined/);
  } finally {
    box.cleanup();
  }
});
