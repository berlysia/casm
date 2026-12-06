import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveThread } from "../src/project/derive.ts";
import { findCard } from "../src/project/human.ts";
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

test("pause holds until the person speaks", () => {
  const c = created();
  const paused = [c, finished(1), ev("thread.paused", { reason: "loop" }, "hub")];
  assert.equal(state(paused, record("done", ["done"])), "paused");
  const resumed = [...paused, ev("message", { text: "go", from: "human" }, "human")];
  const view = deriveThread(resumed, T, () => record("done", ["done"]));
  assert.equal(view.state, "idle");
  assert.equal(view.undelivered.length, 1);
});
