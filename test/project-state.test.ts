import assert from "node:assert/strict";
import { test } from "node:test";
import { wakeBody } from "../src/project/body.ts";
import { cardsOf, deriveAll, deriveThread } from "../src/project/derive.ts";
import { wakeDecision } from "../src/project/diagnostics.ts";
import { answerEvents, findCard } from "../src/project/human.ts";
import { missingRelays } from "../src/project/relay.ts";
import type { Event } from "../src/project/store.ts";
import type { SessionRecord } from "../src/state.ts";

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
    answer(option: number) {
      const state = deriveThread(events, T, lookup).state;
      const written = answerEvents(
        findCard(events, id),
        option,
        { assurance: "tty" },
        state === "done" || state === "failed",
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
