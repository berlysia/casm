import { registerRuntime, setHubSsh } from "../src/project/runtime.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  COORD,
  append,
  appendEvents,
  policyOf,
  readConfig,
  setPolicy,
  setVerify,
} from "../src/project/store.ts";
import type { NewEvent } from "../src/project/store.ts";
import { requireRecord } from "../src/run.ts";
import { readRecord, saveRecord } from "../src/state.ts";
import { parentRecord } from "./helpers.ts";
import type { WebConfig } from "../src/project/web/config.ts";
import { GRACE_MS, noticeTag, notifyOnce, ntfySender, RATE_MS } from "../src/project/web/notify.ts";
import type { Sender } from "../src/project/web/notify.ts";
import { projectBox } from "./project-helpers.ts";
import { needs } from "./requirements.ts";

const needsTcp = await needs("tcp-listen");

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

// Held work reaches the person only after an independent check, here one already closed.
function independentlyChecked(dir: string) {
  const request = append(dir, "demo", {
    kind: "thread.requested",
    origin: "agent",
    thread: COORD,
    workKind: "review",
    after: [T],
  });
  const reviewer = "t-0000beef";
  appendEvents(dir, "demo", () => [
    { kind: "thread.created", origin: "hub", thread: reviewer, requestSeq: request.seq },
    { kind: "thread.closed", origin: "human", thread: reviewer, verdict: "adopted" },
  ]);
}

for (const hold of [null, "human", "agent", "protected"] as const)
  test(`review notification under automatic delivery (${hold ?? "none"})`, async (t) => {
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
    if (hold && hold !== "protected") independentlyChecked(dir);
    const r = recorder();
    let clock = Date.now();
    const run = () => notifyOnce(dir, config, r.send, { now: () => clock });
    await run();
    if (hold && hold !== "protected")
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
    await run();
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
      {
        kind: "delivery.gate",
        origin: "hub",
        thread: T,
        reason:
          hold === "protected"
            ? "保護パスを変更しています: CODEOWNERS"
            : "最新コミットの verify が通過していません",
      },
    ]);
    await run();
    // An approval waits GRACE_MS: the hub often clears a gate within seconds.
    assert.equal(r.sent.length, 0);
    clock += GRACE_MS;
    await run();
    // Only a hold or protected path needs approval. The hub handles verification.
    assert.deepEqual(
      r.sent.map((s) => s.body.split(" — ")[0]),
      hold ? ["納品を承認してください"] : [],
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
      if (name === "hold") independentlyChecked(dir);
      if (unauthorized)
        // The policy still says auto, but no person approved this revision.
        appendEvents(dir, "demo", () => [
          { kind: "policy.changed", origin: "hub", policy: policyOf(readConfig(dir, "demo")) },
        ]);
      const r = recorder();
      let clock = Date.now();
      const run = () => notifyOnce(dir, config, r.send, { now: () => clock });
      await run();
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
      await run();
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
      await run();
      clock += GRACE_MS;
      await run();
      assert.deepEqual(
        r.sent.map((s) => s.body.split(" — ")[0]),
        ["納品を承認してください"],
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
  await run(GRACE_MS + 1);
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0]!.body, /^止まった案件を確かめてください — /);
  appendEvents(box.dir, "demo", () => [{ ...failure, reason: "second" }, report("failed")]);
  const later = GRACE_MS + 1 + RATE_MS;
  await run(later);
  assert.equal(r.sent.length, 1);
  await run(later + GRACE_MS);
  assert.equal(r.sent.length, 2);
  assert.match(r.sent[1]!.body, /^失敗した案件を確かめてください — /);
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
  await run(GRACE_MS + 1);
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0]!.body, /^止まった案件を確かめてください/);
  appendEvents(box.dir, "demo", () => [{ ...blocked, turn: 2 }]);
  const later = GRACE_MS + 1 + RATE_MS;
  await run(later);
  await run(later + GRACE_MS);
  assert.equal(r.sent.length, 2);
  assert.match(r.sent[1]!.body, /^止まった担当に返事をしてください/);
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
  await notifyOnce(box.dir, config, r.send, { now: () => Date.now() + GRACE_MS });
  assert.deepEqual(
    r.sent.map((s) => s.body.split(" — ")[0]),
    ["端末で SSH 鍵を解錠してください（demo）", "止まった担当に返事をしてください"],
  );
});

test("the coordinator's cards are sent at once and its replies are not sent", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const r = recorder();
  const run = (now: number) => notifyOnce(box.dir, config, r.send, { now: () => now });
  const reply = { kind: "reply", origin: "agent" as const, thread: COORD, text: "SECRET REPLY" };
  await run(0);
  appendEvents(box.dir, "demo", () => [reply, { ...ask, thread: COORD }]);
  await run(1);
  assert.deepEqual(r.sent, [
    {
      body: "カードに答えてください — 調整役（demo）",
      click: "https://hub.tail0000.ts.net:8444/#/p/demo",
    },
  ]);
  appendEvents(box.dir, "demo", () => [reply, { ...reply, text: "次の報告" }]);
  await run(GRACE_MS + RATE_MS);
  assert.equal(r.sent.length, 1);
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

test("cards and failures are sent; review_ready, replies, progress and posts are not", async () => {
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
    // The blocked report went with the card, and the reply is read in the window.
    assert.equal(r.sent.length, 1);
    assert.equal(
      r.sent[0]!.body,
      "カードに答えてください — ログインの不具合を直す 秘密のブリーフ本文はここには出ない、とても長い題名を四十（demo）",
    );
    assert.equal(r.sent[0]!.click, `https://hub.tail0000.ts.net:8444/#/p/demo/t/${T}`);
    clock += RATE_MS;
    appendEvents(box.dir, "demo", () => [
      report("review_ready"),
      { kind: "thread.failed", origin: "hub", thread: T, reason: "x" },
      report("failed"),
    ]);
    await notifyOnce(box.dir, config, r.send, { ...quiet, now: () => clock });
    assert.equal(r.sent.length, 1);
    clock += GRACE_MS;
    await notifyOnce(box.dir, config, r.send, { ...quiet, now: () => clock });
    assert.deepEqual(
      r.sent.slice(1).map((s) => s.body.split(" — ")[0]),
      ["失敗した案件を確かめてください"],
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

test("ntfySender posts the body with a Click header", needsTcp, async () => {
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
  assert.match(r.sent[0]!.body, /SSH 鍵を解錠/);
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
  await run(GRACE_MS + 1);
  assert.match(r.sent[0]!.body, /止まった案件/);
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
  await run(GRACE_MS + 1 + RATE_MS);
  assert.match(r.sent[1]!.body, /SSH/);
  setHubSsh(box.dir, null);
  advance();
  await run(2 * GRACE_MS + 2 * RATE_MS);
  assert.equal(r.sent.length, 2);
});

test("a held review keeps one approval notice across a mechanical sync", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  const turn = worker(dir);
  independentlyChecked(dir);
  const r = recorder();
  let time = Date.now();
  // Each pass is a grace period after the last, so a held approval goes out on the next pass.
  const now = () => (time += GRACE_MS + 1);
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
  assert.equal(r.sent.length, 0);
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
  await notifyOnce(dir, config, r.send, { now });
  assert.equal(r.sent.length, 2);
});

// A manual approval, checked by the coordinator, that stops asking within GRACE_MS (here the
// person closes the thread from a terminal) is never sent.
test("an approval that ends within the grace period is not sent", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  const project = readConfig(dir, "demo");
  setPolicy(
    dir,
    "demo",
    { ...policyOf(project), delivery: { mode: "manual" } },
    { assurance: "tty" },
    { ...project, policyRevision: project.policyRevision ?? 0 },
  );
  const turn = worker(dir);
  const r = recorder();
  let clock = Date.now();
  const run = () => notifyOnce(dir, config, r.send, { now: () => clock });
  await run();
  appendEvents(dir, "demo", () => [
    { ...turn, kind: "state", origin: "agent", state: "review_ready" },
    { ...turn, kind: "turn.finished", origin: "hub", status: "done" },
    {
      kind: "thread.reviewed",
      origin: "agent",
      thread: T,
      from: COORD,
      head: "head",
      checks: "ok",
    },
  ]);
  await run();
  clock += GRACE_MS - 1;
  appendEvents(dir, "demo", () => [
    { kind: "thread.closed", origin: "human", thread: T, verdict: "adopted" },
  ]);
  await run();
  clock += GRACE_MS;
  await run();
  assert.deepEqual(r.sent, []);
});

// The hub was expected to take the delivery, then the person put a hold on it: the approval is
// sent once it has waited on the person for GRACE_MS.
test("an automatic delivery that stops being automatic is sent after the grace period", async (t) => {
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
  independentlyChecked(dir);
  const r = recorder();
  let clock = Date.now();
  const run = () => notifyOnce(dir, config, r.send, { now: () => clock });
  await run();
  appendEvents(dir, "demo", () => [
    { ...turn, kind: "state", origin: "agent", state: "review_ready" },
    { ...turn, kind: "turn.finished", origin: "hub", status: "done" },
    {
      kind: "thread.reviewed",
      origin: "agent",
      thread: T,
      from: COORD,
      head: "head",
      checks: "ok",
    },
    {
      kind: "delivery.gate",
      origin: "hub",
      thread: T,
      reason: "最新コミットの verify が通過していません",
    },
  ]);
  await run();
  clock += 10 * 60 * 1000;
  await run();
  assert.equal(r.sent.length, 0);
  appendEvents(dir, "demo", () => [
    { ...turn, kind: "delivery.hold", origin: "human", hold: true, reason: "確認" },
  ]);
  await run();
  assert.equal(r.sent.length, 0);
  clock += GRACE_MS;
  await run();
  assert.deepEqual(
    r.sent.map((s) => s.body),
    [`納品を承認してください — ${created.title.slice(0, 40)}（demo）`],
  );
});

test("a final automatic check failure notifies as a stop even while approval is unavailable", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  setVerify(dir, "demo", { command: ["false"], screenshot: true });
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
  const run = (now: number) => notifyOnce(dir, config, r.send, { now: () => now });
  await run(0);
  const started = append(dir, "demo", {
    kind: "verify.started",
    origin: "hub",
    about: T,
    commit: "head",
    commandKey: JSON.stringify({ command: ["false"], screenshot: true }),
  });
  appendEvents(dir, "demo", () => [
    { ...turn, kind: "state", origin: "agent", state: "review_ready" },
    { ...turn, kind: "turn.finished", origin: "hub", status: "done" },
    {
      kind: "thread.reviewed",
      origin: "agent",
      thread: T,
      from: COORD,
      head: "head",
      checks: "ok",
    },
    {
      kind: "delivery.gate",
      origin: "hub",
      thread: T,
      reason: "UI 変更のラスタ画像がスレッドの棚にありません",
    },
  ]);
  await run(1);
  await run(GRACE_MS + 1);
  assert.equal(r.sent.length, 0);
  append(dir, "demo", {
    kind: "verify.finished",
    origin: "hub",
    about: T,
    started: started.seq,
    ok: false,
  });
  await run(GRACE_MS + 2);
  await run(2 * GRACE_MS + 2);
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0]!.body, /^止まった案件を確かめてください/);
});

test("notices for one thread share a tag, so a newer one replaces the older", () => {
  const notice = { project: "demo", thread: T, title: "題" };
  assert.equal(noticeTag({ ...notice, kind: "card" }), `demo/${T}`);
  assert.equal(noticeTag({ ...notice, kind: "delivery" }), `demo/${T}`);
  assert.equal(noticeTag({ ...notice, thread: COORD, kind: "ssh_locked" }), "demo/ssh");
});

test("human work notifies once across a delayed report, a card answer and another turn", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const turn = worker(box.dir);
  const r = recorder();
  const run = (now: number) => notifyOnce(box.dir, config, r.send, { now: () => now });
  await run(0);
  const state = {
    ...turn, kind: "state", origin: "agent" as const, state: "blocked", waitFor: "human",
    task: "確認", steps: "手順書", result: "成否",
  };
  const done = { ...turn, kind: "turn.finished", origin: "hub" as const, status: "done" };
  const [card, request] = appendEvents(box.dir, "demo", () => [{ ...ask, ...turn }, state, done]);
  await run(1);
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0]!.body, /^あなたの作業待ち/);
  assert.match(r.sent[0]!.click, /decisions\?work=t-0123abcd/);
  appendEvents(box.dir, "demo", () => [
    { kind: "card.answered", origin: "human", thread: T, card: "c-" + card!.seq, option: 1 },
    { ...report("blocked"), casmId: turn.casmId, displayState: "no_question" },
  ]);
  await run(GRACE_MS);
  appendEvents(box.dir, "demo", () => [{ ...state, turn: 2 }, { ...done, turn: 2 }]);
  await run(2 * GRACE_MS);
  await run(3 * GRACE_MS);
  assert.equal(r.sent.length, 1);
  // A result and a new task in the same poll start a distinct wait.
  appendEvents(box.dir, "demo", () => [
    { kind: "message", origin: "human", thread: T, workResult: request!.seq, text: "完了" },
    { ...state, turn: 3, task: "別の端末で確認" },
    { ...done, turn: 3 },
  ]);
  await run(3 * GRACE_MS + 1);
  assert.equal(r.sent.length, 2);
  assert.match(r.sent[1]!.body, /^あなたの作業待ち/);
});
