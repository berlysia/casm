import { registerRuntime, setHubSsh } from "../src/project/runtime.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { COORD, appendEvents, policyOf, readConfig, setPolicy } from "../src/project/store.ts";
import type { NewEvent } from "../src/project/store.ts";
import { requireRecord } from "../src/run.ts";
import { readRecord, saveRecord } from "../src/state.ts";
import { parentRecord } from "./helpers.ts";
import type { WebConfig } from "../src/project/web/config.ts";
import { notifyOnce, ntfySender, RATE_MS } from "../src/project/web/notify.ts";
import type { Sender } from "../src/project/web/notify.ts";
import { projectBox } from "./project-helpers.ts";

const config: WebConfig = {
  owner: "me@example.com",
  host: "hub.tail0000.ts.net",
  httpsPort: 8444,
  port: 7417,
  notify: { ntfy: "https://ntfy.example/topic" },
};
const T = "t-0123abcd";
const CASM = "00000000-0000-4000-8000-000000000001";
const created = {
  kind: "thread.created",
  origin: "human" as const,
  thread: T,
  casmId: CASM,
  handle: `codex:casm-${CASM}`,
  title:
    "ログインの不具合を直す 秘密のブリーフ本文はここには出ない、とても長い題名を四十文字で切る",
  agent: "codex",
  brief: "SECRET BRIEF",
};
const ask = {
  kind: "ask",
  origin: "agent" as const,
  thread: T,
  casmId: CASM,
  turn: 1,
  question: "SECRET QUESTION",
  options: [
    { label: "SECRET OPTION", consequence: "x" },
    { label: "no", consequence: "y" },
  ],
  recommended: 0,
};
const report = (state: string) => ({
  kind: "report",
  origin: "hub" as const,
  thread: COORD,
  about: T,
  state,
  casmId: CASM,
  turn: 1,
});

function recorder(): { sent: { body: string; click: string }[]; send: Sender } {
  const sent: { body: string; click: string }[] = [];
  return { sent, send: async (body, click) => void sent.push({ body, click }) };
}
const quiet = { wait: async () => {}, log: () => {} };

function worker(dir: string) {
  const handle = parentRecord(dir, null, "codex");
  const record = requireRecord(dir, handle);
  const { casmId } = record;
  record.worktree = {
    repo: dir,
    path: dir,
    branch: "topic",
    base: "base",
    head: "head",
    commits: 1,
    removed: false,
    error: null,
  };
  saveRecord(dir, record);
  appendEvents(dir, "demo", () => [{ ...created, handle, casmId, mode: "worktree" }]);
  return { thread: T, casmId, turn: 1 };
}

for (const hold of [null, "human", "agent"] as const)
  test(`review notification under automatic delivery (hold: ${hold ?? "none"})`, async (t) => {
    const box = projectBox();
    t.after(box.cleanup);
    const { dir } = box;
    const project = readConfig(dir, "demo");
    setPolicy(
      dir,
      "demo",
      { ...policyOf(project), delivery: { mode: "auto" } },
      { assurance: "tty" },
      { ...project, policyRevision: project.policyRevision ?? 0 },
    );
    const turn = worker(dir);
    const r = recorder();
    await notifyOnce(dir, config, r.send);
    if (hold)
      appendEvents(dir, "demo", () => [
        {
          ...turn,
          kind: "delivery.hold",
          origin: hold,
          ...(hold === "agent" && { from: T }),
          hold: true,
          reason: "確認",
        },
      ]);
    appendEvents(dir, "demo", () => [
      { ...turn, kind: "state", origin: "agent", state: "review_ready" },
      { ...turn, kind: "turn.finished", origin: "hub", status: "done" },
      { ...report("review_ready"), casmId: turn.casmId },
    ]);
    await notifyOnce(dir, config, r.send);
    // The coordinator checks the plan first, so the finished turn alone asks nothing of the person.
    assert.equal(r.sent.length, 0);
    appendEvents(dir, "demo", () => [
      {
        kind: "thread.reviewed",
        origin: "agent",
        thread: T,
        from: COORD,
        head: "head",
        checks: "ok",
      },
      { kind: "delivery.gate", origin: "hub", thread: T, reason: "承認が必要" },
    ]);
    await notifyOnce(dir, config, r.send);
    assert.deepEqual(
      r.sent.map((s) => s.body.split(" — ")[0]),
      ["demo: 納品の承認待ち"],
    );
  });

// Threads that stay out of automatic delivery wait for the coordinator first, including while
// the hub merges the default branch into the worktree before approval (the hub owns delivery).
// The person hears of them once the coordinator has checked the plan.
const kept: Record<string, { manual?: true; unauthorized?: true; events: NewEvent[] }> = {
  directTainted: {
    events: [
      {
        kind: "turn.finished",
        origin: "hub",
        status: "done",
        tainted: true,
        taintSource: "direct",
      },
    ],
  },
  manual: { manual: true, events: [] },
  rejected: { events: [{ kind: "protocol.rejected", origin: "hub", reason: "bad line" }] },
  "tainted without authorization": {
    unauthorized: true,
    events: [
      {
        kind: "message",
        origin: "hub",
        from: COORD,
        text: "x",
        tainted: true,
        taintSource: "inherited",
      },
    ],
  },
  hold: { events: [{ kind: "delivery.hold", origin: "human", hold: true, reason: "確認" }] },
};
for (const [name, { manual, unauthorized, events }] of Object.entries(kept))
  for (const preparing of [false, true])
    test(`review notice waits for the coordinator for ${name}${preparing ? " while the hub prepares" : ""}`, async (t) => {
      const box = projectBox();
      t.after(box.cleanup);
      const { dir } = box;
      const project = readConfig(dir, "demo");
      setPolicy(
        dir,
        "demo",
        { ...policyOf(project), delivery: { mode: manual ? "manual" : "auto" } },
        { assurance: "tty" },
        { ...project, policyRevision: project.policyRevision ?? 0 },
      );
      const turn = worker(dir);
      if (unauthorized)
        // The policy still says auto, but no person approved this revision.
        appendEvents(dir, "demo", () => [
          { kind: "policy.changed", origin: "hub", policy: policyOf(readConfig(dir, "demo")) },
        ]);
      const r = recorder();
      await notifyOnce(dir, config, r.send);
      appendEvents(dir, "demo", () => [
        ...events.map((e) => ({ ...turn, ...e })),
        { ...turn, kind: "state", origin: "agent", state: "review_ready" },
        { ...turn, kind: "turn.finished", origin: "hub", status: "done" },
        ...(preparing
          ? [
              {
                ...turn,
                kind: "delivery.progress",
                origin: "hub" as const,
                stage: "updating",
                base: "base",
              },
            ]
          : []),
        { ...report("review_ready"), casmId: turn.casmId },
      ]);
      await notifyOnce(dir, config, r.send);
      assert.equal(r.sent.length, 0);
      appendEvents(dir, "demo", () => [
        ...(preparing
          ? [{ ...turn, kind: "delivery.progress", origin: "hub" as const, stage: "review" }]
          : []),
        {
          kind: "thread.reviewed",
          origin: "agent",
          thread: T,
          from: COORD,
          head: "head",
          checks: "ok",
        },
        { kind: "delivery.gate", origin: "hub", thread: T, reason: "承認が必要" },
      ]);
      await notifyOnce(dir, config, r.send);
      assert.deepEqual(
        r.sent.map((s) => s.body.split(" — ")[0]),
        ["demo: 納品の承認待ち"],
      );
    });

test("a thread fit for automatic delivery has no review notice while the hub prepares", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  const project = readConfig(dir, "demo");
  setPolicy(
    dir,
    "demo",
    { ...policyOf(project), delivery: { mode: "auto" } },
    { assurance: "tty" },
    { ...project, policyRevision: project.policyRevision ?? 0 },
  );
  const turn = worker(dir);
  const r = recorder();
  await notifyOnce(dir, config, r.send);
  appendEvents(dir, "demo", () => [
    { ...turn, kind: "state", origin: "agent", state: "review_ready" },
    { ...turn, kind: "turn.finished", origin: "hub", status: "done" },
    { ...turn, kind: "delivery.progress", origin: "hub", stage: "updating", base: "base" },
    { ...report("review_ready"), casmId: turn.casmId },
  ]);
  await notifyOnce(dir, config, r.send);
  assert.deepEqual(r.sent, []);
});

test("a stop covers the later failure report only while its reason is unchanged", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const r = recorder();
  const run = (now: number) => notifyOnce(box.dir, config, r.send, { now: () => now });
  await run(0);
  const failure = { kind: "thread.failed", origin: "hub" as const, thread: T, reason: "first" };
  appendEvents(box.dir, "demo", () => [created, failure]);
  await run(1);
  appendEvents(box.dir, "demo", () => [report("failed")]);
  await run(2 * RATE_MS);
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0]!.body, /停止/);
  appendEvents(box.dir, "demo", () => [{ ...failure, reason: "second" }, report("failed")]);
  await run(3 * RATE_MS);
  assert.equal(r.sent.length, 2);
  assert.match(r.sent[1]!.body, /失敗/);
});

test("a blocked stop covers its report but not a report from another turn", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const turn = worker(box.dir);
  const r = recorder();
  const run = (now: number) => notifyOnce(box.dir, config, r.send, { now: () => now });
  await run(0);
  appendEvents(box.dir, "demo", () => [
    { ...turn, kind: "state", origin: "agent", state: "blocked", waitFor: "human", reason: "連絡" },
    { ...turn, kind: "turn.finished", origin: "hub", status: "done" },
  ]);
  await run(1);
  const blocked = { ...report("blocked"), casmId: turn.casmId, displayState: "no_question" };
  appendEvents(box.dir, "demo", () => [blocked]);
  await run(2 * RATE_MS);
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0]!.body, /停止/);
  appendEvents(box.dir, "demo", () => [{ ...blocked, turn: 2 }]);
  await run(3 * RATE_MS);
  assert.equal(r.sent.length, 2);
  assert.match(r.sent[1]!.body, /連絡待ち/);
});

test("a no-question report covers the worker stop exposed after SSH unlock", async (t) => {
  const box = projectBox();
  const finish = registerRuntime(box.dir, "hub", box.env);
  t.after(() => {
    finish();
    box.cleanup();
  });
  const turn = worker(box.dir);
  const r = recorder();
  await notifyOnce(box.dir, config, r.send);
  setHubSsh(box.dir, {
    state: { locked: true, since: "first", watcher: "keys", command: "unlock", error: "private" },
    operations: { demo: [T] },
  });
  appendEvents(box.dir, "demo", () => [
    { ...turn, kind: "state", origin: "agent", state: "blocked", waitFor: "human", reason: "連絡" },
    { ...turn, kind: "turn.finished", origin: "hub", status: "done" },
    { ...report("blocked"), casmId: turn.casmId, displayState: "no_question" },
  ]);
  await notifyOnce(box.dir, config, r.send);
  setHubSsh(box.dir, null);
  appendEvents(box.dir, "demo", () => [{ ...turn, kind: "post", origin: "agent", text: "ok" }]);
  await notifyOnce(box.dir, config, r.send, { now: () => Date.now() + 2 * RATE_MS });
  assert.deepEqual(
    r.sent.map((s) => s.body.split(" — ")[0]),
    ["demo: SSH 鍵の解錠を待っています", "demo: 連絡待ち"],
  );
});

test("only an exact coordinator question in this pass covers a reply", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const r = recorder();
  const run = (now: number) => notifyOnce(box.dir, config, r.send, { now: () => now });
  const reply = { kind: "reply", origin: "agent" as const, thread: COORD, text: ask.question };
  const card = { ...ask, thread: COORD };
  await run(0);
  appendEvents(box.dir, "demo", () => [reply, card]);
  await run(1);
  assert.deepEqual(
    r.sent.map((s) => s.body),
    ["demo: カード — 調整役"],
  );
  appendEvents(box.dir, "demo", () => [card, reply, { ...reply, text: reply.text + " 追記" }]);
  await run(2 * RATE_MS);
  assert.equal(r.sent.length, 3);
  assert.match(r.sent[2]!.body, /調整役の返信/);
  appendEvents(box.dir, "demo", () => [created, ask, reply]);
  await run(3 * RATE_MS);
  assert.equal(r.sent.length, 5);
});

test("the first pass starts at the tail and sends nothing from the past", async () => {
  const box = projectBox();
  try {
    appendEvents(box.dir, "demo", () => [created, ask]);
    const r = recorder();
    await notifyOnce(box.dir, config, r.send, quiet);
    await notifyOnce(box.dir, config, r.send, quiet);
    assert.equal(r.sent.length, 0);
    assert.equal(statSync(join(box.dir, "web", "notify.json")).mode & 0o777, 0o600);
  } finally {
    box.cleanup();
  }
});

test("cards, review_ready, failed and coordinator replies are sent; progress and posts are not", async () => {
  const box = projectBox();
  try {
    const r = recorder();
    await notifyOnce(box.dir, config, r.send, quiet);
    appendEvents(box.dir, "demo", () => [
      created,
      { kind: "progress", origin: "agent", thread: T, casmId: CASM, turn: 1, text: "SECRET" },
      { kind: "post", origin: "agent", thread: T, casmId: CASM, turn: 1, text: "SECRET POST" },
    ]);
    await notifyOnce(box.dir, config, r.send, quiet);
    assert.equal(r.sent.length, 0);
    appendEvents(box.dir, "demo", () => [
      ask,
      report("blocked"),
      { kind: "reply", origin: "agent", thread: COORD, text: "SECRET REPLY" },
    ]);
    let clock = 0;
    await notifyOnce(box.dir, config, r.send, { ...quiet, now: () => clock });
    // The blocked report went with the card: one notice for the thread, one for the reply.
    assert.equal(r.sent.length, 2);
    assert.equal(
      r.sent[0]!.body,
      "demo: カード — ログインの不具合を直す 秘密のブリーフ本文はここには出ない、とても長い題名を四十",
    );
    assert.equal(r.sent[0]!.click, `https://hub.tail0000.ts.net:8444/#/p/demo/t/${T}`);
    assert.equal(r.sent[1]!.body, "demo: 調整役の返信 — 調整役");
    assert.equal(r.sent[1]!.click, "https://hub.tail0000.ts.net:8444/#/p/demo");
    clock += RATE_MS;
    appendEvents(box.dir, "demo", () => [report("review_ready"), report("failed")]);
    await notifyOnce(box.dir, config, r.send, { ...quiet, now: () => clock });
    assert.deepEqual(
      r.sent.slice(2).map((s) => s.body.split(" — ")[0]),
      ["demo: 確認待ち", "demo: 失敗"],
    );
    for (const { body } of r.sent) assert.doesNotMatch(body, /SECRET/);
  } finally {
    box.cleanup();
  }
});

test("the same kind on the same thread is sent at most once a minute", async () => {
  const box = projectBox();
  try {
    const r = recorder();
    let clock = 1_000_000;
    const options = { ...quiet, now: () => clock };
    await notifyOnce(box.dir, config, r.send, options);
    appendEvents(box.dir, "demo", () => [created, ask]);
    await notifyOnce(box.dir, config, r.send, options);
    appendEvents(box.dir, "demo", () => [{ ...ask, turn: 2 }]);
    clock += RATE_MS - 1;
    await notifyOnce(box.dir, config, r.send, options);
    assert.equal(r.sent.length, 1);
    appendEvents(box.dir, "demo", () => [{ ...ask, turn: 3 }]);
    clock += 1;
    await notifyOnce(box.dir, config, r.send, options);
    assert.equal(r.sent.length, 2);
  } finally {
    box.cleanup();
  }
});

test("after a restart the read position carries on and nothing is sent twice", async () => {
  const box = projectBox();
  try {
    const r = recorder();
    await notifyOnce(box.dir, config, r.send, quiet);
    appendEvents(box.dir, "demo", () => [created, ask]);
    await notifyOnce(box.dir, config, r.send, quiet);
    // A new process: the state comes from notify.json only.
    await notifyOnce(box.dir, config, r.send, { ...quiet, now: () => Date.now() + RATE_MS });
    assert.equal(r.sent.length, 1);
  } finally {
    box.cleanup();
  }
});

test("a send that keeps failing is retried 3 times, logged, and the position still moves on", async () => {
  const box = projectBox();
  try {
    let tries = 0;
    const logs: string[] = [];
    const failing: Sender = async () => {
      tries += 1;
      throw new Error("down");
    };
    const options = { wait: async () => {}, log: (line: string) => void logs.push(line) };
    await notifyOnce(box.dir, config, failing, options);
    appendEvents(box.dir, "demo", () => [created, ask]);
    await notifyOnce(box.dir, config, failing, options);
    assert.equal(tries, 3);
    assert.equal(logs.length, 1);
    const r = recorder();
    await notifyOnce(box.dir, config, r.send, { ...quiet, now: () => Date.now() + RATE_MS });
    assert.equal(r.sent.length, 0);
  } finally {
    box.cleanup();
  }
});

test("ntfySender posts the body with a Click header", async () => {
  const seen: { body: string; click: unknown }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ body: Buffer.concat(chunks).toString("utf8"), click: req.headers.click });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    await ntfySender(`http://127.0.0.1:${port}/topic`)(
      "demo: カード — t",
      "https://x/#/p/demo",
      "demo/t/card",
    );
    assert.deepEqual(seen, [{ body: "demo: カード — t", click: "https://x/#/p/demo" }]);
  } finally {
    server.close();
  }
});

test("one SSH notice per wait, including a web restart with no ledger movement", async (t) => {
  const box = projectBox();
  const finish = registerRuntime(box.dir, "hub", box.env);
  t.after(() => {
    finish();
    box.cleanup();
  });
  const r = recorder();
  const ssh = {
    locked: true,
    since: "first",
    watcher: "keys" as const,
    command: "keys ssh unlock",
    error: "private Git error",
  };
  const wait = (since: string) =>
    setHubSsh(box.dir, { state: { ...ssh, since }, operations: { demo: ["checkout"] } });
  const run = (now: number) => notifyOnce(box.dir, config, r.send, { now: () => now });
  await run(0);
  wait("first");
  await run(1);
  await run(2 * RATE_MS);
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0]!.body, /SSH 鍵の解錠/);
  assert.ok(!r.sent[0]!.body.includes("private"));
  setHubSsh(box.dir, null);
  wait("second");
  await run(3 * RATE_MS);
  assert.equal(r.sent.length, 2);
});

test("unlocking SSH does not repeat a decision hidden during the wait", async (t) => {
  const box = projectBox();
  const finish = registerRuntime(box.dir, "hub", box.env);
  t.after(() => {
    finish();
    box.cleanup();
  });
  const r = recorder();
  const run = (now: number) => notifyOnce(box.dir, config, r.send, { now: () => now });
  await run(0);
  appendEvents(box.dir, "demo", () => [
    created,
    { kind: "thread.failed", origin: "hub", thread: T },
  ]);
  await run(1);
  assert.match(r.sent[0]!.body, /停止/);
  setHubSsh(box.dir, {
    state: {
      locked: true,
      since: "first",
      watcher: "keys",
      command: "keys ssh unlock",
      error: "private",
    },
    operations: { demo: [T] },
  });
  const advance = () =>
    appendEvents(box.dir, "demo", () => [
      { kind: "post", origin: "agent", thread: T, casmId: CASM, turn: 1, text: "progress" },
    ]);
  advance();
  await run(2 * RATE_MS);
  assert.match(r.sent[1]!.body, /SSH/);
  setHubSsh(box.dir, null);
  advance();
  await run(3 * RATE_MS);
  assert.equal(r.sent.length, 2);
});

test("a held review keeps one approval notice across a mechanical sync", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  const turn = worker(dir);
  const r = recorder();
  let time = Date.now();
  const now = () => (time += RATE_MS + 1);
  await notifyOnce(dir, config, r.send, { now });
  const review = {
    kind: "thread.reviewed",
    origin: "agent" as const,
    thread: T,
    from: COORD,
    checks: "checked",
  };
  appendEvents(dir, "demo", () => [
    { ...turn, kind: "state", origin: "agent", state: "review_ready" },
    { ...turn, kind: "turn.finished", origin: "hub", status: "done" },
    { kind: "delivery.hold", thread: T, origin: "human", hold: true, reason: "review" },
    { ...review, head: "head" },
  ]);
  await notifyOnce(dir, config, r.send, { now });
  assert.equal(r.sent.length, 1);
  const progress = { kind: "delivery.progress", thread: T, origin: "hub" as const };
  appendEvents(dir, "demo", () => [{ ...progress, stage: "updating" }]);
  await notifyOnce(dir, config, r.send, { now });
  const record = readRecord(dir, turn.casmId);
  record.worktree!.head = "next";
  saveRecord(dir, record);
  appendEvents(dir, "demo", () => [
    { ...progress, stage: "review", mechanicalSync: true, syncedFrom: "head", syncedHead: "next" },
  ]);
  await notifyOnce(dir, config, r.send, { now });
  assert.equal(r.sent.length, 1);
  record.worktree!.head = "other";
  saveRecord(dir, record);
  appendEvents(dir, "demo", () => [{ ...review, head: "other" }]);
  await notifyOnce(dir, config, r.send, { now });
  assert.equal(r.sent.length, 2);
});
