import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveThread } from "../src/project/derive.ts";
import { findCard } from "../src/project/human.ts";
import type { Event } from "../src/project/store.ts";
import type { SessionRecord } from "../src/state.ts";

import type { TestContext } from "node:test";
import { writeFileSync } from "node:fs";
import { eventBody } from "../src/project/body.ts";
import { deliverySummary } from "../src/project/coordinator.ts";
import { handoffProblem } from "../src/project/handoff.ts";
import { sweep } from "../src/project/hub.ts";
import { ingestTurn } from "../src/project/ingest.ts";
import { append, readConfig, readEvents, type NewEvent } from "../src/project/store.ts";
import { recordLookup } from "../src/project/thread.ts";
import { requireRecord } from "../src/run.ts";
import { acquireKeyedLock, acquireLock, processStart, saveRecord } from "../src/state.ts";
import { createWorktree } from "../src/worktree.ts";
import { parentRecord, repo, sandbox } from "./helpers.ts";
import { hubOnce, projectBox } from "./project-helpers.ts";

const T = "t-0123abcd";
let seq = 0;
function ev(kind: string, fields: Record<string, unknown> = {}, origin = "agent"): Event {
  return {
    v: 1,
    seq: ++seq,
    at: new Date().toISOString(),
    kind,
    origin,
    thread: T,
    ...fields,
  } as Event;
}
function record(status: SessionRecord["status"], turns: ("done" | "failed")[]): SessionRecord {
  return {
    status,
    reason: status === "failed" ? "boom" : null,
    turns: turns.map((s) => ({ status: s })),
  } as unknown as SessionRecord;
}
const created = (): Event =>
  ev(
    "thread.created",
    { casmId: "A", handle: "codex:casm-A", title: "t", agent: "codex" },
    "human",
  );
const finished = (turn: number, status = "done"): Event =>
  ev("turn.finished", { casmId: "A", turn, status }, "hub");
const card = (turn = 1): Event =>
  ev("ask", {
    casmId: "A",
    turn,
    question: "q",
    options: [
      { label: "a", consequence: "x" },
      { label: "b", consequence: "y" },
    ],
    recommended: 0,
  });
function state(events: Event[], rec: SessionRecord | null): string {
  return deriveThread(events, T, () => rec).state;
}

test("derived thread states follow the table", () => {
  const c = created();
  assert.equal(state([c], record("running", [])), "working");
  assert.equal(state([c, finished(1)], record("done", ["done"])), "idle");
  const ask = card();
  const blocked = [c, ask, finished(1)];
  assert.equal(state(blocked, record("done", ["done"])), "blocked");
  const answered = [
    ...blocked,
    ev("card.answered", { card: `c-${ask.seq}`, option: 1, label: "a" }, "human"),
  ];
  const view = deriveThread(answered, T, () => record("done", ["done"]));
  assert.equal(view.state, "idle");
  assert.equal(view.undelivered.length, 1);
  const both = [
    c,
    card(),
    ev("state", { casmId: "A", turn: 1, state: "review_ready" }),
    finished(1),
  ];
  assert.equal(state(both, record("done", ["done"])), "blocked");
  // Going on in a later turn without the answer withdraws the question (it no longer blocks).
  const movedOn = [
    ...both,
    ev("state", { casmId: "A", turn: 2, state: "review_ready" }),
    finished(2),
  ];
  const movedView = deriveThread(movedOn, T, () => record("done", ["done", "done"]));
  assert.equal(movedView.state, "review_ready");
  assert.equal(movedView.cards[0]!.withdrawn !== null, true);
  assert.throws(() => findCard(movedOn, movedView.cards[0]!.card), { message: /Card withdrawn/ });
  const ready = [c, ev("state", { casmId: "A", turn: 1, state: "review_ready" }), finished(1)];
  assert.equal(state(ready, record("done", ["done"])), "review_ready");
  const withMessage = [...ready, ev("message", { text: "more", from: "human" }, "human")];
  const readyView = deriveThread(withMessage, T, () => record("done", ["done"]));
  assert.equal(readyView.state, "review_ready");
  assert.equal(readyView.undelivered.length, 1);
  const closed = [...withMessage, ev("thread.closed", {}, "human")];
  const closedView = deriveThread(closed, T, () => record("done", ["done"]));
  assert.equal(closedView.state, "done");
  assert.equal(closedView.undelivered.length, 0);
  assert.equal(state([c, ev("thread.failed", { reason: "spawn" }, "hub")], null), "failed");
  assert.equal(state([c], record("done", ["done"])), "failed");
  assert.equal(state([c], record("failed", ["failed"])), "failed");
  assert.equal(state([c, finished(1, "failed")], record("failed", ["failed"])), "failed");
});

const source = "t-00983d40";
const successor = "t-fade1e85";
const handoff = { kind: "thread.handoff", thread: source, to: successor };
const finish = {
  kind: "thread.close",
  thread: source,
  handedTo: successor,
  reason: "比較結果を受領",
};

function handoffBox(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  const events = () => readEvents(dir, "demo");
  const add = (event: NewEvent) => append(dir, "demo", event);
  function turn(worker: SessionRecord) {
    const thread = worker.project!.thread;
    const base = { thread, casmId: worker.casmId, turn: worker.turns.length + 1 };
    add({
      kind: "state",
      origin: "agent",
      ...base,
      ...(thread === source
        ? { state: "blocked", waitFor: "coordinator" }
        : { state: "review_ready" }),
    });
    add({ kind: "turn.finished", origin: "hub", ...base, status: "done" });
    worker.turns.push({
      status: "done",
      reason: null,
      result: null,
      startedAt: null,
      finishedAt: null,
      promptFirstLine: null,
      promptSha256: null,
    });
    saveRecord(dir, worker);
  }
  function create(thread: string) {
    const handle = parentRecord(dir, null);
    const worker = requireRecord(dir, handle);
    const role = thread === "coord" ? "coordinator" : "thread";
    worker.project = { name: "demo", thread, role };
    add({
      kind: "thread.created",
      origin: "hub",
      thread,
      casmId: worker.casmId,
      role,
      handle,
      mode: worker.mode,
    });
    if (thread === "coord") saveRecord(dir, worker);
    else turn(worker);
    return worker;
  }
  const coord = create("coord");
  function run(ops: object[], external = false) {
    const start = events().length;
    const lines = ops.map((op) => "@casm " + JSON.stringify(op)).join("\n");
    assert.ok(ingestTurn(dir, coord, lines, "done", null, external).ok);
    return events().slice(start, -1);
  }
  const view = (thread: string) => deriveThread(events(), thread, recordLookup(dir));
  return { ...box, events, add, turn, create, coord, run, view };
}

test("handoff keeps external context on the coordinator notice and repeats only after a new turn", async (t) => {
  const { automaticBlock } = await import("../src/project/derive.ts");
  const { needsVerifyApproval } = await import("../src/project/verify.ts");
  const f = handoffBox(t);
  const original = f.create(source);
  f.create(successor);
  f.add({ kind: "thread.closed", origin: "hub", thread: successor, auto: true });
  const gate = () => {
    const view = f.view(source);
    return [
      view.directTainted,
      view.tainted,
      automaticBlock(view),
      needsVerifyApproval(view, readConfig(f.dir, "demo"), f.events()),
    ];
  };
  assert.deepEqual(gate(), [false, false, undefined, false]);
  const [notice] = f.run([handoff], true);
  assert.equal(notice?.kind, "thread.handoff");
  assert.deepEqual(gate(), [false, false, undefined, false]);
  assert.equal(eventBody(notice!, new Map(), new Map()).tainted, true);
  assert.equal(notice!.noticeTaintSource, "direct");
  assert.equal(notice!.tainted, undefined);
  assert.equal(notice!.taintSource, undefined);
  assert.deepEqual(
    f.view("coord").undelivered.map((e) => e.seq),
    [notice!.seq],
  );
  f.add({ kind: "delivered", thread: "coord", origin: "hub", seqs: [notice!.seq] });
  assert.deepEqual(f.run([handoff]), []);
  assert.equal(f.view("coord").undelivered.length, 0);
  f.turn(original);
  assert.deepEqual(gate(), [false, false, undefined, false]);
  assert.match(String(f.run([finish])[0]?.reason), /再開/);
  assert.deepEqual(
    f.run([handoff, handoff]).map((e) => e.kind),
    ["thread.handoff"],
  );
  const [closed] = f.run([finish], true);
  assert.equal(closed?.handedTo, successor);
  assert.equal(eventBody(closed!, new Map(), new Map()).tainted, true);
  assert.deepEqual(gate(), [false, false, undefined, false]);
});

test("legacy coordinator handoff context stays on its notice without masking a worker's own external use", () => {
  const worker = { casmId: "A", turn: 1, taintSource: "direct", tainted: true };
  const notice = ev("thread.handoff", {
    from: "coord",
    to: successor,
    tainted: true,
    taintSource: "direct",
  });
  const history = [created(), finished(1), notice];
  const view = () => deriveThread(history, T, () => record("done", ["done"]));
  assert.equal(view().directTainted, false);
  assert.equal(view().tainted, false);
  assert.equal(eventBody(notice, new Map(), new Map()).tainted, true);
  history.push(ev("post", worker));
  assert.equal(view().directTainted, true);
  assert.equal(view().tainted, true);
});

test("handoff rejects a successor already closed before the source was created, including legacy links", (t) => {
  const f = handoffBox(t);
  f.create(successor);
  f.add({ kind: "thread.closed", origin: "hub", thread: successor, auto: true });
  f.create(source);
  const [refusal] = f.run([handoff]);
  assert.equal(refusal?.kind, "protocol.rejected");
  assert.match(String(refusal?.reason), /起票/);
  f.add({ ...handoff, origin: "agent", from: "coord" });
  const [end] = f.run([finish]);
  assert.equal(end?.kind, "protocol.rejected");
  assert.match(String(end?.reason), /起票/);
  assert.equal(f.view(source).state, "blocked");
});

test("handoff rejects cycles and a successor resumed after its closure", (t) => {
  const f = handoffBox(t);
  f.create(source);
  const target = f.create(successor);
  assert.equal(f.run([handoff])[0]?.kind, "thread.handoff");
  const [reverse] = f.run([{ ...handoff, thread: successor, to: source }]);
  assert.equal(reverse?.kind, "protocol.rejected");
  assert.match(String(reverse?.reason), /循環/);
  f.add({ kind: "thread.closed", origin: "hub", thread: successor, auto: true });
  assert.match(deliverySummary(f.dir, "demo"), /終了できます/);
  f.turn(target);
  assert.equal(f.run([finish])[0]?.kind, "protocol.rejected");
  assert.equal(f.view(source).state, "blocked");
});

test("handoff needs a verifiable Git worktree even with unchanged recorded hashes", (t) => {
  const box = sandbox();
  t.after(box.cleanup);
  const tree = createWorktree(box.dir, repo(box.root), "12345678", box.env);
  const history: Event[] = [];
  const records = new Map<string, SessionRecord>();
  for (const thread of [source, successor]) {
    const writable = thread === source;
    const mode = writable ? "worktree" : "read-only";
    const common = { thread, casmId: thread };
    records.set(thread, {
      ...record("done", ["done"]),
      ...common,
      mode,
      aliases: [thread],
      cloud: null,
      write: writable,
      cwd: tree.path,
      worktree: writable ? tree : null,
      project: { name: "demo", thread, role: "thread" },
    });
    history.push(
      ev("thread.created", { ...common, role: "thread", handle: thread, mode }, "hub"),
      ev("state", {
        ...common,
        turn: 1,
        ...(writable ? { state: "blocked", waitFor: "coordinator" } : { state: "review_ready" }),
      }),
      ev("turn.finished", { ...common, turn: 1, status: "done" }, "hub"),
    );
  }
  history.push(
    ev("thread.closed", { thread: successor, auto: true }, "hub"),
    ev("thread.handoff", { ...handoff, from: "coord" }),
  );
  const check = (deadline?: number) =>
    handoffProblem(history, "demo", source, successor, (id) => records.get(id) ?? null, deadline);
  assert.equal(check(), undefined);
  assert.match(check(0)!, /時間切れ/);
  const home = tree.repo;
  tree.repo += "/missing";
  assert.match(check()!, /作業場所/);
  tree.repo = home;
  const previous = process.env.GIT_INDEX_FILE;
  try {
    // A zero-byte file cannot be parsed as a Git index. Ref and worktree lookups still work.
    process.env.GIT_INDEX_FILE = home + "/.gitkeep";
    writeFileSync(process.env.GIT_INDEX_FILE, "");
    assert.match(check()!, /起点の一致/);
  } finally {
    if (previous === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previous;
  }
});

test("manual handoff respects session and launch locks, preceding input, and suppresses success reports", async (t) => {
  const f = handoffBox(t);
  const original = f.create(source);
  const target = f.create(successor);
  f.add({ kind: "thread.closed", origin: "hub", thread: successor, auto: true });
  assert.equal(f.run([finish])[0]?.kind, "protocol.rejected");
  const [requested] = f.run([
    { kind: "thread.new", agent: "codex", title: "比較", brief: "比較", handoffFrom: source },
  ]);
  assert.equal(requested?.kind, "thread.requested");
  assert.equal(requested?.handoffFrom, source);
  assert.equal(f.run([handoff])[0]?.kind, "protocol.rejected");
  f.add({ kind: "thread.refused", origin: "hub", thread: "coord", about: requested!.seq });
  assert.equal(f.run([handoff])[0]?.kind, "thread.handoff");
  assert.match(deliverySummary(f.dir, "demo"), /manual.*引き継ぎ済みとして終了できます/s);
  for (const worker of [original, target]) {
    const release = acquireLock(f.dir, worker.aliases[0]!);
    try {
      assert.equal(f.run([finish])[0]?.kind, "protocol.rejected");
    } finally {
      release();
    }
    const launched = acquireKeyedLock(f.dir, "launch:" + worker.casmId);
    try {
      const [refusal] = f.run([finish]);
      assert.equal(refusal?.kind, "protocol.rejected");
      assert.match(String(refusal?.reason), /起動中/);
    } finally {
      launched();
    }
  }
  const [input, rejected] = f.run([{ kind: "thread.send", thread: source, text: "追加" }, finish]);
  assert.equal(input?.kind, "message");
  assert.equal(rejected?.kind, "protocol.rejected");
  assert.match(deliverySummary(f.dir, "demo"), /未配達/);
  const [, end] = f.run([{ kind: "message.withdraw", thread: source, seqs: [input!.seq] }, finish]);
  assert.equal(end?.kind, "thread.closed");
  assert.equal(end?.handedTo, successor);
  assert.equal(end?.verdict, undefined);
  assert.match(deliverySummary(f.dir, "demo"), /manual/);
  assert.equal(
    f.run([
      { kind: "thread.new", agent: "codex", title: "後続", brief: "後続", after: [source] },
    ])[0]?.kind,
    "protocol.rejected",
  );
  f.coord.status = "running";
  f.coord.pid = process.pid;
  f.coord.processStart = processStart(process.pid);
  saveRecord(f.dir, f.coord);
  await sweep(f.dir, f.env, "demo", hubOnce);
  const successes = f
    .events()
    .filter((e) => e.kind === "report" && e.state === "done")
    .map((e) => e.about);
  assert.deepEqual(successes, [successor]);
});

test("a renewed session ignores the old session's turns", () => {
  const events: Event[] = [
    {
      v: 1,
      seq: ++seq,
      at: "",
      kind: "thread.created",
      origin: "hub",
      thread: "coord",
      casmId: "A",
      role: "coordinator",
    },
    {
      v: 1,
      seq: ++seq,
      at: "",
      kind: "turn.finished",
      origin: "hub",
      thread: "coord",
      casmId: "A",
      turn: 1,
      status: "failed",
    },
    {
      v: 1,
      seq: ++seq,
      at: "",
      kind: "coordinator.renewed",
      origin: "human",
      thread: "coord",
      casmId: "B",
      handle: "claude:casm-B",
    },
  ];
  const view = deriveThread(events, "coord", (id) =>
    id === "B" ? record("done", []) : record("failed", ["failed"]),
  );
  assert.equal(view.casmId, "B");
  assert.equal(view.turns, 0);
  assert.equal(view.state, "idle");
});

test("pause holds until the person speaks", () => {
  const c = created();
  const paused = [c, finished(1), ev("thread.paused", { reason: "loop" }, "hub")];
  assert.equal(state(paused, record("done", ["done"])), "paused");
  const resumed = [...paused, ev("message", { text: "go", from: "human" }, "human")];
  const view = deriveThread(resumed, T, () => record("done", ["done"]));
  assert.equal(view.state, "idle");
  assert.equal(view.undelivered.length, 1);
});

test("hold survives replay and a changed head until the person releases it", async () => {
  const { automaticBlock, deliveryGate } = await import("../src/project/derive.ts");
  const events = [created(), finished(1), ev("delivery.gate", { reason: "古い理由" }, "hub")];
  const view = () => deriveThread([...events], T, () => record("done", ["done"]));
  events.push(ev("delivery.hold", { from: "coord", hold: true, reason: "画像" }));
  assert.match(automaticBlock(view()) ?? "", /画像/);
  events.push(ev("delivery.approved", {}, "human"));
  events.push(ev("delivery.progress", { stage: "review", invalidated: true }, "hub"));
  assert.equal(view().deliveryHold?.reason, "画像");
  events.push(ev("delivery.gate", { reason: "古い理由" }, "hub"));
  events.push(ev("delivery.hold", { hold: false }, "human"));
  assert.equal(view().deliveryHold, null);
  assert.equal(automaticBlock(view()), undefined);
  assert.ok(!deliveryGate(events, T));
});

test("hold atomically releases only automatic approvals, up to publication", async () => {
  const { holdEvents } = await import("../src/project/hold.ts");
  const { approvedDelivery, pendingApprovals } = await import("../src/project/delivery-state.ts");
  const actor = { origin: "agent" as const, casmId: "coordinator", turn: 1 };
  const creation = created();
  const auto = ev("delivery.approved", { auto: true }, "hub");
  const events = [creation, auto, ev("delivery.progress", { stage: "checks" }, "hub")];
  const changes = holdEvents(events, T, "確認", actor);
  const replay = [...events, ...changes.map((e) => ev(e.kind, e, e.origin))];
  assert.equal(approvedDelivery(replay, T), undefined);
  assert.equal(pendingApprovals(replay).size, 0);
  assert.equal(replay.at(-1)?.stage, "review");
  assert.equal(deriveThread(replay, T, () => null).deliveryHold?.reason, "確認");
  const signed = [...replay, ev("delivery.approved", { plan: {} }, "human")];
  assert.equal(holdEvents(signed, T, undefined, actor).length, 1);
  for (const marker of [
    ev("delivery.publishing", {}, "hub"),
    ev("delivery.progress", { stage: "merging" }, "hub"),
    ev("delivery.progress", { stage: "merged" }, "hub"),
  ])
    assert.throws(() => holdEvents([...events, marker], T, "確認", actor), /取り込みを開始/);
});

test("hold queues a reviewed head without a gate and preserves verification trust", async () => {
  const { decisionsOf, deliveryAutomation } = await import("../src/project/derive.ts");
  const { needsVerifyApproval } = await import("../src/project/verify.ts");
  const policy = {
    delivery: { mode: "auto" }, coordinatorTurns: 10, spawnPolicy: "auto", autonomousSpawnLimit: 12,
  } as const;
  const config: import("../src/project/store.ts").ProjectConfig = {
    schemaVersion: 1, name: "demo", createdAt: "", repo: "/demo", coordinator: "codex",
    agents: ["codex"], autonomy: { coordinatorTurns: 10, threadSendsPerDay: 20 },
    delivery: policy.delivery, policyRevision: 1,
  };
  const head = "a".repeat(40);
  const rec = record("done", ["done"]);
  rec.worktree = { head, branch: "casm/test" } as NonNullable<SessionRecord["worktree"]>;
  const events = [
    created(),
    ev("policy.changed", { assurance: "tty", policy, policyRevision: 1 }, "human"),
    ev("state", { casmId: "A", turn: 1, state: "review_ready" }),
    finished(1),
    ev("post", { tainted: true, taintSource: "inherited" }),
    ev("thread.reviewed", { from: "coord", head, checks: "確認" }),
  ];
  const view = () => deriveThread(events, T, () => rec);
  const automation = () => deliveryAutomation(events, view(), "auto", true, false);
  assert.equal(automation().state, "waiting");
  events.push(ev("delivery.hold", { hold: true, reason: "画像" }, "human"));
  assert.equal(automation().state, "excluded");
  assert.match(decisionsOf(events, [view()], policy).items[0]!.reason, /画像/);
  assert.equal(needsVerifyApproval(view(), config, events), false);
  events.push(ev("post", { tainted: true, taintSource: "direct" }));
  assert.equal(needsVerifyApproval(view(), config, events), true);
});
