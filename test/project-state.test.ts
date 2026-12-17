import assert from "node:assert/strict";
import { test } from "node:test";
import { wakeBody } from "../src/project/body.ts";
import { automaticBlock, cardsOf, deriveAll, deriveThread } from "../src/project/derive.ts";
import { pendingInputReason } from "../src/project/delivery-state.ts";
import { wakeDecision } from "../src/project/diagnostics.ts";
import { answer, answerEvents, findCard } from "../src/project/human.ts";
import { missingRelays } from "../src/project/relay.ts";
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
import { human, hubOnce, projectBox } from "./project-helpers.ts";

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
    {
      kind: "thread.new",
      work: "impl",
      routeReason: "テスト",
      agent: "codex",
      title: "比較",
      brief: "比較",
      handoffFrom: source,
    },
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
      {
        kind: "thread.new",
        work: "impl",
        routeReason: "テスト",
        agent: "codex",
        title: "後続",
        brief: "後続",
        after: [source],
      },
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

// A successor the person closed with a card left open, answered afterwards. An answer the successor
// had to take never reaches it, so it goes to the coordinator; the source can close once that
// notice is delivered. A confirmation of what the successor already did holds nothing up.
for (const [name, irreversible, option, waits] of [
  ["an overturned recommendation", false, "2", true],
  ["a required card, recommended option", true, "1", true],
  ["a required card, another option", true, "2", true],
  ["a confirmed recommendation", false, "1", false],
] as const)
  test(`a successor's late answer and the source's close: ${name}`, (t) => {
    const f = handoffBox(t);
    f.create(source);
    const target = f.create(successor);
    const asked = f.add({
      kind: "ask",
      origin: "agent",
      thread: successor,
      casmId: target.casmId,
      turn: target.turns.length,
      question: "どちら",
      options: [
        { label: "A", consequence: "a" },
        { label: "B", consequence: "b" },
      ],
      recommended: 0,
      irreversible,
    });
    f.add({ kind: "thread.closed", origin: "human", thread: successor });
    assert.equal(f.run([handoff])[0]?.kind, "thread.handoff");
    answer(f.dir, "demo", `c-${asked.seq}`, option, {}, human);
    const relay = f.events().findLast((e) => e.kind === "card.relayed")!;
    assert.equal(relay.direct, true);
    if (waits) {
      const [refusal] = f.run([finish]);
      assert.equal(refusal?.kind, "protocol.rejected");
      assert.match(String(refusal?.reason), /未配達/);
      assert.ok(f.view("coord").undelivered.some((e) => e.seq === relay.seq));
      f.add({ kind: "delivered", origin: "hub", thread: "coord", seqs: [relay.seq] });
    }
    const [closed] = f.run([finish]);
    assert.equal(closed?.kind, "thread.closed");
    assert.equal(closed?.handedTo, successor);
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

// A thread that asked and went on with the recommendation, next to an idle coordinator. The hub's
// own writes are added by hand, so these run without a ledger or a process.
function answering() {
  const coordinator = ev(
    "thread.created",
    { thread: "coord", casmId: "C", handle: "claude:casm-C", role: "coordinator" },
    "hub",
  );
  const ask: Event = { ...card(), irreversible: false, question: "どちらで進めますか" };
  const events: Event[] = [
    coordinator,
    { ...finished(1), thread: "coord", casmId: "C" },
    created(),
    ask,
    ev("state", { casmId: "A", turn: 1, state: "review_ready" }),
    finished(1),
  ];
  const id = `c-${ask.seq}`;
  const lookup = () => record("done", ["done"]);
  const coord = () => deriveThread(events, "coord", lookup);
  return {
    events,
    lookup,
    ask,
    id,
    coord,
    thread: () => deriveThread(events, T, lookup),
    decision: () => wakeDecision(coord(), false, 10, events),
    answer(option: number | null, text: string | null = null) {
      const state = deriveThread(events, T, lookup).state;
      const written = answerEvents(
        findCard(events, id),
        option,
        { assurance: "tty" },
        state === "done" || state === "failed",
        text,
      );
      for (const { kind, origin, ...fields } of written) events.push(ev(kind, fields, origin));
    },
    body() {
      const views = new Map(deriveAll(events, lookup).map((v) => [v.thread, v]));
      const pending = coord().undelivered;
      return wakeBody("demo", "coord", pending, cardsOf(events), views, events);
    },
    deliver() {
      const seqs = coord().undelivered.map((e) => e.seq);
      events.push(ev("delivered", { thread: "coord", seqs, casmId: "C", turn: 2 }, "hub"));
    },
  };
}

test("an answer to a live thread waits for the coordinator's next wake", () => {
  const w = answering();
  w.answer(2);
  // The thread still gets it, and the coordinator is not woken for it.
  assert.deepEqual(
    w.thread().undelivered.map((e) => e.kind),
    ["card.answered"],
  );
  assert.deepEqual(w.coord().undelivered, []);
  assert.equal(w.decision(), "idle");
  w.events.push(
    ev("message", { text: "理由はこちら", from: "human", replyTo: w.ask.seq }, "human"),
    ev("message", { text: "代理の投稿", from: "claude:x", vouched: true, replyTo: w.ask.seq }),
    ev("message", { thread: "coord", text: "どうなった", from: "human" }, "human"),
  );
  assert.equal(w.decision(), "ready");
  const { text } = w.body();
  assert.match(text, new RegExp(`スレッド ${T}（t）のカード ${w.id} に人が答えた`));
  assert.match(text, /^> 質問: どちらで進めますか$/m);
  assert.match(text, /^> 答え: 2\. b — y$/m);
  assert.match(text, /^> 添えられた発言（seq \d+）: 理由はこちら$/m);
  assert.doesNotMatch(text, /代理の投稿/);
  assert.match(text, /スレッドにも hub が届ける/);
  w.deliver();
  assert.deepEqual(w.coord().undelivered, []);
  assert.equal(w.thread().undelivered.length, 3);
});

test("confirming the recommendation reaches the coordinator with the completion", () => {
  const w = answering();
  w.answer(1);
  assert.deepEqual(w.thread().undelivered, []);
  assert.deepEqual(w.coord().undelivered, []);
  w.events.push(
    ev("thread.closed", { auto: true }, "hub"),
    ev("report", { thread: "coord", about: T, state: "done", casmId: "A", turn: 1 }, "hub"),
  );
  assert.equal(w.decision(), "ready");
  const { text } = w.body();
  assert.match(text, /が done になった/);
  assert.match(text, /^> 答え: 1\. a — x$/m);
  assert.match(text, /推奨案と同じなので、スレッドには届けていない/);
  assert.doesNotMatch(text, /未回答のまま/);
});

test("words beside the recommended option still reach the thread and the coordinator", () => {
  const w = answering();
  w.answer(1, "ただしテストは後回しでよい");
  const pending = w.thread().undelivered;
  assert.deepEqual(
    pending.map((e) => e.kind),
    ["card.answered"],
  );
  const written = cardsOf(w.events).get(w.id)!;
  assert.deepEqual(
    [written.answered?.option, written.answered?.label, written.answered?.text],
    [1, "a", "ただしテストは後回しでよい"],
  );
  const views = new Map(deriveAll(w.events, w.lookup).map((v) => [v.thread, v]));
  const toThread = wakeBody("demo", T, pending, cardsOf(w.events), views, w.events).text;
  assert.match(
    toThread,
    new RegExp(`カード ${w.id} で人が選択肢 1（.*）を選んだ。文も添えた。推奨どおりなので`),
  );
  assert.match(toThread, /人の答えの文（人の発言として扱う）:\n> ただしテストは後回しでよい/);
  w.events.push(ev("message", { thread: "coord", text: "どうなった", from: "human" }, "human"));
  const { text } = w.body();
  assert.match(text, /^> 答え: 1\. a — x$/m);
  assert.match(text, /^> 答えの文（人の発言）: ただしテストは後回しでよい$/m);
  assert.match(text, /スレッドにも hub が届ける/);
});

test("words alone answer a card without an option", () => {
  const w = answering();
  w.answer(null, "どちらでもなく、まず原因を調べてほしい");
  const pending = w.thread().undelivered;
  assert.deepEqual(
    pending.map((e) => [e.kind, e.option, e.label, e.text]),
    [["card.answered", undefined, undefined, "どちらでもなく、まず原因を調べてほしい"]],
  );
  const written = cardsOf(w.events).get(w.id)!;
  assert.deepEqual([written.answered?.option, written.answered?.label], [null, null]);
  const views = new Map(deriveAll(w.events, w.lookup).map((v) => [v.thread, v]));
  const toThread = wakeBody("demo", T, pending, cardsOf(w.events), views, w.events).text;
  assert.match(
    toThread,
    new RegExp(`カード ${w.id} に人が選択肢を選ばず、文で答えた。推奨の「a」で進めた分を`),
  );
  assert.match(toThread, /^> どちらでもなく、まず原因を調べてほしい$/m);
  w.events.push(ev("message", { thread: "coord", text: "どうなった", from: "human" }, "human"));
  const { text } = w.body();
  assert.match(text, /^> 答え: 選択肢を選ばず、文で答えた$/m);
  assert.match(text, /^> 答えの文（人の発言）: どちらでもなく、まず原因を調べてほしい$/m);
});

test("a card left open at completion is named, and a later answer wakes the coordinator", () => {
  const w = answering();
  w.events.push(
    ev("thread.closed", { verdict: "discarded" }, "human"),
    ev("report", { thread: "coord", about: T, state: "done", casmId: "A", turn: 1 }, "hub"),
  );
  assert.match(w.body().text, /次のカードは未回答のまま完了した/);
  assert.match(w.body().text, new RegExp(`^> カード ${w.id}: どちらで進めますか$`, "m"));
  w.deliver();
  w.events.push(ev("coordinator.paused", { thread: "coord" }, "hub"));
  w.answer(2);
  assert.deepEqual(w.thread().undelivered, []);
  // It is the person's word, so it also ends a pause.
  assert.equal(w.decision(), "ready");
  assert.match(w.body().text, /^> 答え: 2\. b — y$/m);
  assert.match(w.body().text, /完了していて答えを受け取っていない/);
  w.deliver();
  assert.equal(w.decision(), "idle");
});

test("a hub restart neither loses nor repeats an answer, and tainted cards stay tainted", () => {
  const w = answering();
  w.ask.tainted = true;
  w.events.push(ev("thread.closed", { verdict: "discarded" }, "human"));
  w.answer(2);
  const relay = w.coord().undelivered[0]!;
  assert.equal(relay.kind, "card.relayed");
  assert.equal(w.body().tainted, true);
  // The hub stopped after reserving the wake: the released reservation leaves the answer pending.
  const claim = { thread: "coord", seqs: [relay.seq], casmId: "C", turn: 2 };
  const claimed = ev("queue.claimed", claim, "hub");
  w.events.push(claimed, ev("queue.released", { ...claim, claim: claimed.seq }, "hub"));
  const reread = () =>
    deriveThread(JSON.parse(JSON.stringify(w.events)), "coord", () => record("done", ["done"]));
  assert.deepEqual(
    reread().undelivered.map((e) => e.seq),
    [relay.seq],
  );
  w.deliver();
  assert.deepEqual(reread().undelivered, []);
});

test("answers in a ledger from before the notice do not wake the coordinator", () => {
  const w = answering();
  w.events.push(
    ev("card.answered", { card: w.id, option: 1, label: "a" }, "human"),
    ev("thread.closed", { auto: true }, "hub"),
  );
  assert.deepEqual(w.coord().undelivered, []);
  assert.equal(w.decision(), "idle");
});

// What the hub writes each sweep, until it has nothing more to write.
function restore(w: ReturnType<typeof answering>): Event[] {
  const written = missingRelays(w.events, w.lookup).map(({ kind, origin, ...fields }) =>
    ev(kind, fields, origin),
  );
  w.events.push(...written);
  assert.deepEqual(missingRelays(w.events, w.lookup), []);
  return written;
}

for (const how of ["thread.failed", "turn.finished"])
  test(`an answer lost to a failure (${how}) ends the coordinator's pause and is told once`, () => {
    const w = answering();
    w.answer(2);
    // The limit was reached after the answer, so the first notice is older than the pause.
    w.events.push(ev("coordinator.paused", { thread: "coord" }, "hub"));
    assert.deepEqual(restore(w), []);
    w.events.push(
      how === "thread.failed" ? ev(how, { reason: "boom" }, "hub") : finished(2, "failed"),
      ev("report", { thread: "coord", about: T, state: "failed", casmId: "A", turn: 1 }, "hub"),
    );
    assert.equal(w.thread().state, "failed");
    assert.equal(w.decision(), "paused");
    const [notice] = restore(w);
    assert.equal(notice?.direct, true);
    assert.equal(w.decision(), "ready");
    assert.equal(w.body().text.match(/^> 答え: 2\. b — y$/gm)?.length, 1);
    assert.match(w.body().text, /失敗していて答えを受け取っていない/);
    w.deliver();
    assert.deepEqual(restore(w), []);
    assert.deepEqual(w.coord().undelivered, []);
    // The pause is over, as after an answer given once the thread had failed.
    assert.equal(w.coord().state, "idle");
    assert.equal(w.coord().autonomousWakes, 0);
  });

test("a failure adds no notice when the thread, the coordinator or a retry has the answer", () => {
  const failed = () => ev("thread.failed", { reason: "boom" }, "hub");
  const taken = answering();
  taken.answer(2);
  const seqs = taken.thread().undelivered.map((e) => e.seq);
  taken.events.push(ev("delivered", { seqs, casmId: "A", turn: 2 }, "hub"), failed());
  assert.deepEqual(restore(taken), []);

  const told = answering();
  told.answer(2);
  told.events.push(ev("message", { thread: "coord", text: "どう", from: "human" }, "human"));
  told.deliver();
  told.events.push(failed());
  assert.deepEqual(restore(told), []);

  const confirmed = answering();
  confirmed.answer(1);
  confirmed.events.push(failed());
  assert.deepEqual(restore(confirmed), []);

  const retried = answering();
  retried.answer(2);
  retried.events.push(finished(2, "failed"));
  retried.events.push(ev("message", { text: "もう一度", from: "human" }, "human"));
  assert.deepEqual(restore(retried), []);
});

test("a notice cut off from its answer is restored as planned, but never for older ledgers", () => {
  for (const ended of [false, true]) {
    const w = answering();
    if (ended) w.events.push(ev("thread.closed", { verdict: "discarded" }, "human"));
    w.answer(2);
    assert.equal(w.events.pop()!.kind, "card.relayed");
    assert.throws(() => findCard(w.events, w.id), { exitCode: 2 });
    assert.deepEqual(w.coord().undelivered, []);
    const restored = restore(w);
    assert.deepEqual(
      restored.map((e) => [e.kind, e.thread, e.about, e.card, e.direct]),
      [["card.relayed", "coord", T, w.id, ended ? true : undefined]],
    );
    assert.equal(w.decision(), ended ? "ready" : "idle");
  }
  const old = answering();
  old.events.push(
    ev("card.answered", { card: old.id, option: 2, label: "b" }, "human"),
    ev("thread.failed", { reason: "boom" }, "hub"),
  );
  assert.deepEqual(restore(old), []);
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
  assert.match(automaticBlock(view()) ?? "", /調整役が指定.*画像/);
  events.push(ev("delivery.hold", { hold: true, reason: "画像" }, "human"));
  assert.match(automaticBlock(view()) ?? "", /本人が指定.*画像/);
  events.push(ev("delivery.hold", { from: T, hold: true, reason: "画像" }));
  assert.match(automaticBlock(view()) ?? "", /スレッドからの申請.*画像/);
  events.push(ev("delivery.approved", {}, "human"));
  events.push(ev("delivery.progress", { stage: "review", invalidated: true }, "hub"));
  assert.equal(view().deliveryHold?.reason, "画像");
  events.push(ev("delivery.gate", { reason: "古い理由" }, "hub"));
  events.push(ev("delivery.hold", { hold: false }, "human"));
  assert.equal(view().deliveryHold, null);
  assert.equal(automaticBlock(view()), undefined);
  assert.ok(!deliveryGate(events, T));
});

test("worker hold is only available to worktree threads", async () => {
  const { holdEvents } = await import("../src/project/hold.ts");
  const worker = { origin: "agent" as const, from: T, casmId: "A", turn: 1 };
  for (const mode of ["read-only", "cloud", "in-place"]) {
    const events = [{ ...created(), mode }];
    assert.throws(() => holdEvents(events, T, "確認", worker), /worktree/);
  }
});

test("worker hold cannot replace a hold or undo a release", async () => {
  const { holdEvents } = await import("../src/project/hold.ts");
  const { automaticBlock } = await import("../src/project/derive.ts");
  const worker = { origin: "agent" as const, from: T, casmId: "A", turn: 1 };
  const coord = { ...worker, from: "coord" };
  const creation: Event = { ...created(), mode: "worktree" };
  for (const actor of [
    { origin: "human" as const, proof: { assurance: "tty" as const } },
    coord,
    worker,
  ]) {
    const events: Event[] = [creation];
    const apply = (who: typeof actor, reason: string) => {
      const changes = holdEvents(events, T, reason, who);
      for (const change of changes) events.push(ev(change.kind, change, change.origin));
      return changes.map((change) => change.kind);
    };
    const view = () => deriveThread([...events], T, () => null);
    assert.deepEqual(apply(actor, "元の理由"), ["delivery.hold"]);
    const original = view().deliveryHold;
    assert.ok(original);
    assert.deepEqual(apply(worker, "上書き"), ["delivery.hold.refused"]);
    assert.deepEqual(view().deliveryHold, original);
    assert.equal(events.findLast((e) => e.kind === "delivery.hold")?.seq, original.seq);
    events.push(ev("delivery.hold", { hold: false }, "human"));
    assert.deepEqual(apply(worker, "再申請"), ["delivery.hold.refused"]);
    assert.equal(view().deliveryHold, null);
    assert.equal(automaticBlock(view()), undefined);
    assert.deepEqual(apply(coord, "改めて指定"), ["delivery.hold"]);
    assert.equal(view().deliveryHold?.from, "coord");
  }
});

test("hold atomically releases only automatic approvals, up to publication", async () => {
  const { holdEvents } = await import("../src/project/hold.ts");
  const { approvedDelivery, pendingApprovals } = await import("../src/project/delivery-state.ts");
  const actor = { origin: "agent" as const, from: "coord", casmId: "coordinator", turn: 1 };
  const creation: Event = { ...created(), mode: "worktree" };
  const auto = ev("delivery.approved", { auto: true }, "hub");
  const events = [creation, auto, ev("delivery.progress", { stage: "checks" }, "hub")];
  const worker = { ...actor, from: T, casmId: "worker" };
  assert.throws(() => holdEvents(events, T, "確認", { ...worker, from: "t-12345678" }), /自分/);
  assert.throws(() => holdEvents(events, T, undefined, worker), /理由/);
  const changes = holdEvents(events, T, "確認", worker);
  assert.equal(changes[0]?.from, T);
  const replay = [...events, ...changes.map((e) => ev(e.kind, e, e.origin))];
  assert.equal(approvedDelivery(replay, T), undefined);
  assert.equal(pendingApprovals(replay).size, 0);
  assert.equal(replay.at(-1)?.stage, "review");
  assert.equal(deriveThread(replay, T, () => null).deliveryHold?.reason, "確認");
  const signed = [creation, ev("delivery.approved", { plan: {} }, "human")];
  assert.equal(holdEvents(signed, T, undefined, actor).length, 1);
  assert.deepEqual(
    holdEvents(signed, T, "確認", worker).map((e) => e.kind),
    ["delivery.hold"],
  );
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

test("a thread's wake lists its own open cards by number, and a withdrawn one drops out", () => {
  const c = created();
  const open = card();
  const gone = card();
  const message = ev("message", { text: "続けて", from: "human" }, "human");
  const events = [
    c,
    open,
    gone,
    finished(1),
    ev("card.withdrawn", { casmId: "A", turn: 1, card: `c-${gone.seq}`, reason: "不要" }),
    message,
  ];
  const lookup = () => record("done", ["done"]);
  const views = new Map(deriveAll(events, lookup).map((v) => [v.thread, v]));
  const { text } = wakeBody("demo", T, [message], cardsOf(events), views, events);
  assert.match(text, /未回答の自分の問い（答えが要らなくなったら ask\.withdraw/);
  assert.match(text, new RegExp(`^> c-${open.seq} q$`, "m"));
  assert.doesNotMatch(text, new RegExp(`c-${gone.seq}\\b`));
});

for (const [name, fields] of [
  ["peer", { from: "t-1234abcd" }],
  ["proxy", { vouched: true }],
  ["promoted", {}],
] as const) {
  test("notice flag cannot bypass delivery for " + name + " input", () => {
    const events = [
      created(),
      ev("state", { casmId: "A", turn: 1, state: "review_ready" }),
      finished(1),
    ];
    const message = ev("message", { from: "coord", notice: true, text: "確認", ...fields });
    events.push(message);
    if (name === "promoted") events.push(ev("message.promoted", { about: message.seq }, "human"));
    const view = deriveThread(events, T, () => record("done", ["done"]));
    assert.equal(view.state, "review_ready");
    assert.equal(view.notices, undefined);
    assert.deepEqual(view.undelivered.map((e) => e.seq), [message.seq]);
    if (name === "promoted") assert.equal(view.undelivered[0]?.interrupt, true);
    assert.equal(automaticBlock(view), pendingInputReason);
  });
}

test("a coordinator notice cannot bypass an unanswered card", () => {
  const events = [created(), card(), finished(1)];
  const notice = ev("message", { from: "coord", notice: true, text: "参考" });
  const view = deriveThread([...events, notice], T, () => record("done", ["done"]));
  assert.deepEqual(view.notices, [notice]);
  assert.deepEqual(view.undelivered, []);
  assert.equal(view.state, "blocked");
  assert.equal(automaticBlock(view), "未回答のカードがあります");
});
