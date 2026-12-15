import assert from "node:assert/strict";
import { test } from "node:test";
import { wakeDecision } from "../src/project/diagnostics.ts";
import { runHub } from "../src/project/hub.ts";
import { say } from "../src/project/human.ts";
import { detectStalls, failingTests, stallSignals } from "../src/project/stall.ts";
import { appendEvents, readEvents } from "../src/project/store.ts";
import { allThreads } from "../src/project/thread.ts";
import type { Card, Event, ThreadView } from "../src/project/types.ts";
import { projectBox, human, hubOnce, settle } from "./project-helpers.ts";

const T0 = Date.parse("2026-12-16T00:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
let seq = 0;
function ev(kind: string, fields: Record<string, unknown> = {}, min = 0): Event {
  return { v: 1, seq: ++seq, at: at(min), kind, origin: "hub", ...fields } as Event;
}
function view(fields: Partial<ThreadView>): ThreadView {
  return {
    thread: "t-1",
    role: "thread",
    title: "作業",
    agent: "codex",
    model: null,
    effort: null,
    casmId: "c-1",
    branch: null,
    targetRef: null,
    handle: null,
    createdAt: at(0),
    createdSeq: 1,
    requestSeq: null,
    state: "review_ready",
    reason: null,
    lastPost: null,
    progress: null,
    cards: [],
    undelivered: [],
    rejected: 0,
    tainted: false,
    turns: 1,
    lastHumanSeq: 0,
    autonomousWakes: 0,
    after: [],
    ...fields,
  };
}
const coord = view({ thread: "coord", role: "coordinator", state: "idle", casmId: "c-coord" });

test("a delivery gate becomes a sign after ten minutes with the same reason", () => {
  const events = [ev("delivery.gate", { thread: "t-1", reason: "未配達の入力があります" }, 0)];
  const pending = [ev("message", { thread: "t-1" })];
  const views = [coord, view({ undelivered: pending })];
  assert.deepEqual(detectStalls(events, views, T0 + 9 * 60_000), []);
  const [sign] = detectStalls(events, views, T0 + 13 * 60_000);
  assert.equal(sign?.key, "gate:t-1");
  assert.match(sign!.reason, /13 分止まっています: 未配達の入力があります/);
});

test("a version pulled back by syncs twice while waiting for approval is a sign", () => {
  const pulled = (n: number) =>
    ev("delivery.progress", { thread: "t-1", stage: "review", invalidated: true, reason: "r" + n });
  const review = view({ delivery: { stage: "review", label: "", next: "", owner: "人", reason: null } });
  assert.deepEqual(detectStalls([pulled(1)], [coord, review]), []);
  const events = [pulled(1), pulled(2)];
  assert.equal(detectStalls(events, [coord, review])[0]?.key, "withdrawn:t-1");
  const moving = view({ delivery: { stage: "checks", label: "", next: "", owner: "hub", reason: null } });
  assert.deepEqual(detectStalls(events, [coord, moving]), []);
});

test("an answered card the thread still waits on is a sign after five minutes", () => {
  const state = ev("state", { thread: "t-1", casmId: "c-1", state: "blocked", reason: "検査待ち" }, 0);
  const card = {
    card: "c-9",
    thread: "t-1",
    answered: { option: 1, label: "A", seq: state.seq + 1, at: at(1) },
    withdrawn: null,
    proceeding: true,
  } as Card;
  const blocked = view({ state: "blocked", waitFor: "human", cards: [card] });
  assert.deepEqual(detectStalls([state], [coord, blocked], T0 + 5 * 60_000), []);
  assert.equal(detectStalls([state], [coord, blocked], T0 + 6 * 60_000)[0]?.key, "answer:t-1:c-9");
  // Answered before the stop: only a stop that says it waits on a card counts.
  const early = { ...card, answered: { ...card.answered!, seq: 0 } };
  const quiet = view({ state: "blocked", waitFor: "human", cards: [early] });
  assert.deepEqual(detectStalls([state], [coord, quiet], T0 + 60 * 60_000), []);
  const says = { ...state, reason: "カードの回答を待っています" };
  assert.equal(detectStalls([says], [coord, quiet], T0 + 6 * 60_000)[0]?.sign, "answer");
});

test("a request nobody handles, a thread that never starts and a failed start are signs", () => {
  const request = ev("thread.requested", { thread: "coord", title: "調べもの", agent: "codex" }, 0);
  const events = [request, ev("wake.failed", { thread: "t-2", reason: "spawn failed" }, 1)];
  const views = [
    coord,
    view({ thread: "t-1", casmId: null, state: "idle" }),
    view({ thread: "t-2", state: "idle" }),
  ];
  const now = (min: number) =>
    detectStalls(events, views, T0 + min * 60_000).map((d) => d.key).toSorted();
  assert.deepEqual(now(2), ["launch:wake:t-2"]);
  assert.deepEqual(now(11), [
    "launch:request:" + request.seq,
    "launch:thread:t-1",
    "launch:wake:t-2",
  ]);
});

test("failing test names come from spec and TAP output", () => {
  const tail = [
    "✖ failing tests:",
    "✖ the review button is unique (12.5ms)",
    "not ok 3 - the review button is unique",
    "not ok 4 - other # TODO",
  ].join("\n");
  assert.deepEqual(failingTests(tail), ["the review button is unique", "other"]);
});

test("timeouts on several branches and one failure on two branches are signs", () => {
  const check = (about: string, tail: string, min = 0) =>
    ev("verify.finished", { thread: "coord", about, ok: false, exitCode: 1, tail }, min);
  const views = [coord, view({ thread: "t-1" }), view({ thread: "t-2" }), view({ thread: "t-3" })];
  const events = [
    check("t-1", "✖ a (60000ms)\n  error: 'test timed out after 60000ms'"),
    check("t-2", "✖ b (60000ms)\n  failureType: 'testTimeoutFailure'"),
    check("t-3", "✖ a (3ms)"),
  ];
  const waits = [
    ev("verify.waiting", { thread: "coord", about: "t-4", reason: "ほかの検査の終了を待っています" }),
    ev("verify.waiting", { thread: "coord", about: "t-5", reason: "同上" }),
    ev("verify.started", { thread: "coord", about: "t-5" }),
  ];
  const found = detectStalls([...events, ...waits], views, T0 + 60_000);
  const timeouts = found.find((d) => d.sign === "timeouts")!;
  assert.deepEqual(timeouts.targets, ["t-1", "t-2"]);
  assert.match(timeouts.reason, /実行中の検査 1 件、順番待ち 1 件/);
  const same = found.find((d) => d.sign === "same_failure")!;
  assert.deepEqual(same.targets, ["t-1", "t-3"]);
  assert.match(same.reason, /: a$/);
  // An hour later the timeouts are old news; a passing rerun clears the shared failure.
  const later = detectStalls(
    [...events, ev("verify.finished", { thread: "coord", about: "t-3", ok: true }, 70)],
    views,
    T0 + 70 * 60_000,
  );
  assert.deepEqual(later, []);
});

test("a sign starts once and ends once; an unstarted coordinator gets none", () => {
  const gate = ev("delivery.gate", { thread: "t-1", reason: "未配達の入力があります" }, 0);
  const views = [coord, view({ undelivered: [ev("message", { thread: "t-1" })] })];
  const [start] = stallSignals([gate], views, T0 + 11 * 60_000);
  assert.equal(start?.phase, "start");
  assert.equal(start?.thread, "coord");
  const recorded = { ...ev("stall.signal"), ...start } as Event;
  assert.deepEqual(stallSignals([gate, recorded], views, T0 + 30 * 60_000), []);
  const cleared = [coord, view({ undelivered: [] })];
  const [end] = stallSignals([gate, recorded], cleared, T0 + 31 * 60_000);
  assert.equal(end?.phase, "end");
  assert.equal(end?.key, "gate:t-1");
  assert.equal(end?.started, recorded.seq);
  const ended = { ...ev("stall.signal"), ...end } as Event;
  assert.deepEqual(stallSignals([gate, recorded, ended], cleared, T0 + 32 * 60_000), []);
  assert.deepEqual(
    stallSignals([gate], [{ ...coord, casmId: null }, views[1]!], T0 + 11 * 60_000),
    [],
  );
});

test("stall signals alone do not push the coordinator to its autonomy limit", () => {
  const start = ev("stall.signal", { thread: "coord", phase: "start", sign: "gate", key: "k" });
  const report = ev("report", { thread: "coord", about: "t-1", state: "blocked" });
  const limited = { ...coord, autonomousWakes: 10 };
  assert.equal(wakeDecision({ ...limited, undelivered: [start] }, false, 10, []), "ready");
  assert.equal(wakeDecision({ ...limited, undelivered: [start, report] }, false, 10, []), "pause");
});

test("the hub wakes the coordinator for a start, uncounted, and lets an end ride along", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const cycle = async () => {
    const { woke } = await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    return woke;
  };
  box.setResult("ok");
  say(box.dir, "demo", "開始", {}, human, false);
  assert.equal(await cycle(), 1);
  const signal = (phase: string, reason: string) => ({
    kind: "stall.signal",
    origin: "hub" as const,
    thread: "coord",
    phase,
    sign: "gate",
    key: "gate:t-x",
    targets: [],
    reason,
  });
  appendEvents(box.dir, "demo", () => [signal("start", "納品が同じ理由で 12 分止まっています")]);
  assert.equal(await cycle(), 1);
  assert.match(box.logs().at(-1)!.args.at(-1)!, /詰まりの兆候: 納品が同じ理由で止まり続けています/);
  const coordView = () => allThreads(box.dir, "demo").find((v) => v.thread === "coord")!;
  assert.equal(coordView().autonomousWakes, 0);
  // Nothing in the ledger backs the sign, so the same sweep wrote its end, once.
  const signals = () => readEvents(box.dir, "demo").filter((e) => e.kind === "stall.signal");
  assert.deepEqual(
    signals().map((e) => [e.phase, e.origin]),
    [
      ["start", "hub"],
      ["end", "hub"],
    ],
  );
  assert.equal(await cycle(), 0);
  assert.equal(signals().length, 2);
  // An end on its own waits for the next wake.
  appendEvents(box.dir, "demo", () => [signal("end", "解消しました")]);
  assert.equal(await cycle(), 0);
  assert.deepEqual(coordView().undelivered, []);
  say(box.dir, "demo", "続き", {}, human, false);
  assert.equal(await cycle(), 1);
  assert.match(box.logs().at(-1)!.args.at(-1)!, /詰まりの兆候が解消: 納品が同じ理由で止まり続けています/);
});
