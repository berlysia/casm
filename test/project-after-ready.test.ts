import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveThread, standsReady } from "../src/project/derive.ts";
import { append, type Event } from "../src/project/store.ts";
import { newThread, recordLookup, startWaiting, threadView } from "../src/project/thread.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { settle } from "./project-helpers.ts";

// A thread that reported review_ready and then only answered a message (no state line, branch
// unchanged) derives as idle. A thread waiting on it through after must still start.
test("a reply turn after review_ready keeps after dependents starting while the head stays", async (t) => {
  const w = await fixture(t);
  const first = w.events().findLast((e) => e.kind === "turn.finished" && e.thread === w.thread)!;
  assert.equal(first.head, w.tree.head);
  w.setResult('@casm {"kind":"state","state":"review_ready"}');
  const { thread: dependent } = await newThread(w.dir, w.env, {
    project: "demo",
    origin: "human",
    agent: "codex",
    brief: "点検する",
    title: "独立点検",
    mode: "read-only",
    after: [w.thread],
  });
  const reply = (turn: number, fields: Partial<Event>): Event[] => {
    const at = new Date().toISOString();
    const events = w.events();
    const seq = events.at(-1)!.seq;
    return [
      ...events,
      { v: 1, seq: seq + 1, at, origin: "agent", thread: w.thread, casmId: w.casmId, turn,
        kind: "post", text: "返事" },
      { v: 1, seq: seq + 2, at, origin: "hub", thread: w.thread, casmId: w.casmId, turn,
        kind: "turn.finished", status: "done", head: w.tree.head, ...fields },
    ];
  };
  const ready = (events: Event[]) => {
    const view = deriveThread(events, w.thread, recordLookup(w.dir));
    assert.equal(view.state, "idle");
    return standsReady(events, view);
  };
  assert.equal(ready(reply(2, {})), true);
  assert.equal(ready(reply(2, { head: "0".repeat(40) })), false, "the branch moved");
  // Turns recorded before turn.finished carried the head cannot show the branch stayed put.
  const headless = (turn: number) => (e: Event) => {
    if (e.kind !== "turn.finished" || e.turn !== turn) return e;
    const { head: _head, ...rest } = e;
    return rest as Event;
  };
  assert.equal(ready(reply(2, {}).map(headless(2))), false, "a reply turn without a head");
  assert.equal(ready(reply(2, {}).map(headless(1))), false, "a report turn without a head");

  const [post, finished] = reply(2, {}).slice(-2);
  const { v: _v, seq: _s, at: _a, ...postFields } = post!;
  const { v: _v2, seq: _s2, at: _a2, ...finishedFields } = finished!;
  append(w.dir, "demo", postFields as never);
  append(w.dir, "demo", finishedFields as never);
  assert.equal(w.view().state, "idle");
  assert.equal(threadView(w.dir, "demo", dependent).state, "waiting");
  await startWaiting(w.dir, w.env, "demo");
  await settle(w.dir);
  const started = threadView(w.dir, "demo", dependent);
  assert.notEqual(started.state, "waiting");
  assert.equal(started.turns, 1);
});

test("a reply turn that moved the branch leaves after dependents waiting", async (t) => {
  const w = await fixture(t);
  const { thread: dependent } = await newThread(w.dir, w.env, {
    project: "demo",
    origin: "human",
    agent: "codex",
    brief: "点検する",
    title: "独立点検",
    mode: "read-only",
    after: [w.thread],
  });
  append(w.dir, "demo", {
    kind: "turn.finished",
    origin: "hub",
    thread: w.thread,
    casmId: w.casmId,
    turn: 2,
    status: "done",
    head: "0".repeat(40),
  });
  assert.equal(w.view().state, "idle");
  await startWaiting(w.dir, w.env, "demo");
  assert.equal(threadView(w.dir, "demo", dependent).state, "waiting");
});
