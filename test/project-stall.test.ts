import assert from "node:assert/strict";
import { test } from "node:test";
import { wakeBody } from "../src/project/body.ts";
import { automaticBlock, cardsOf, deriveThread } from "../src/project/derive.ts";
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

test("a stop only the person can clear is a sign only until the coordinator reviews the head", () => {
  const stage = { stage: "review" as const, label: "", next: "", owner: "人", reason: null };
  const unreviewed = view({ directTainted: true, delivery: stage });
  // The hub records the gate with automaticBlock's reason; build it the same way, not by copy.
  const reason = automaticBlock(unreviewed);
  assert.ok(reason);
  const events = [ev("delivery.gate", { thread: "t-1", reason }, 0)];
  const later = T0 + 12 * 60_000;
  assert.equal(detectStalls(events, [coord, unreviewed], later)[0]?.key, "gate:t-1");
  const review = { head: "a".repeat(40), at: at(1), checks: "ok" };
  const reviewed = view({ directTainted: true, delivery: { ...stage, review } });
  assert.deepEqual(detectStalls(events, [coord, reviewed], later), []);
  // Any other stop stays a sign after a review.
  const other = [ev("delivery.gate", { thread: "t-1", reason: "verify が通過していません" }, 0)];
  assert.equal(detectStalls(other, [coord, reviewed], later)[0]?.key, "gate:t-1");
});

test("only recent syncs that pull back the reviewed version, untouched by the worker, count", () => {
  const h = (c: string) => c.repeat(40);
  const reviewed = (head: string, min: number) =>
    ev("thread.reviewed", { thread: "t-1", from: "coord", head, checks: "ok" }, min);
  const sync = (from: string, to: string, min: number, mechanical = false) =>
    ev(
      "delivery.progress",
      { thread: "t-1", stage: "review", syncedFrom: from, syncedHead: to, mechanicalSync: mechanical },
      min,
    );
  const stage = { stage: "review" as const, label: "", next: "", owner: "人", reason: null };
  const waiting = view({ delivery: stage });
  const now = T0 + 60 * 60_000;
  // A mechanical sync carries the review forward; a later non-mechanical one pulls it back.
  const twice = [
    reviewed(h("a"), 0),
    sync(h("a"), h("b"), 5, true),
    sync(h("b"), h("c"), 10),
    reviewed(h("c"), 20),
    sync(h("c"), h("d"), 30),
  ];
  const [sign] = detectStalls(twice, [coord, waiting], now);
  assert.equal(sign?.key, "withdrawn:t-1");
  assert.match(sign!.reason, /2 回引っ込みました/);
  const moving = view({ delivery: { ...stage, stage: "checks", owner: "hub" } });
  assert.deepEqual(detectStalls(twice, [coord, moving], now), []);
  // Old pull-backs age out.
  assert.deepEqual(detectStalls(twice, [coord, waiting], T0 + 200 * 60_000), []);
  // Before any review, from a head the worker changed, a hold, or an approval pulled back for
  // another reason: none. Only the last sync below counts.
  const unrelated = [
    sync(h("a"), h("b"), 0),
    reviewed(h("b"), 5),
    ev("turn.finished", { thread: "t-1", status: "done" }, 6),
    sync(h("e"), h("c"), 7),
    reviewed(h("c"), 10),
    ev("delivery.progress", { thread: "t-1", stage: "review", invalidated: true, held: true }, 12),
    ev("delivery.progress", { thread: "t-1", stage: "review", invalidated: true, reason: "r" }, 15),
    sync(h("c"), h("d"), 30),
  ];
  assert.deepEqual(detectStalls(unrelated, [coord, waiting], now), []);
  // A reply turn that changes no code leaves the reviewed version waiting.
  const replied = [
    reviewed(h("a"), 0),
    ev("turn.finished", { thread: "t-1", status: "done" }, 3),
    sync(h("a"), h("b"), 5),
    reviewed(h("b"), 10),
    sync(h("b"), h("c"), 20),
  ];
  assert.equal(detectStalls(replied, [coord, waiting], now)[0]?.key, "withdrawn:t-1");
  // A carried head no longer holds once a turn breaks the chain.
  const carried = [
    reviewed(h("a"), 0),
    sync(h("a"), h("b"), 5, true),
    ev("turn.finished", { thread: "t-1", status: "done" }, 6),
    sync(h("b"), h("c"), 7),
    reviewed(h("c"), 10),
    sync(h("c"), h("d"), 20),
  ];
  assert.deepEqual(detectStalls(carried, [coord, waiting], now), []);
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

test("a wake that mixes a stall signal with other input counts once toward the limit", () => {
  const base = { v: 1, at: at(0), origin: "hub" as const, thread: "coord" };
  let n = 0;
  const events: Event[] = [
    { ...base, seq: ++n, kind: "thread.created", role: "coordinator", casmId: "s", handle: "h" },
    { ...base, seq: ++n, kind: "message", origin: "human", text: "進めて" },
    { ...base, seq: ++n, kind: "delivered", seqs: [2], casmId: "s", turn: 1 },
  ] as Event[];
  const stall = () =>
    ({ ...base, seq: ++n, kind: "stall.signal", phase: "start", sign: "gate", key: "k" + n }) as Event;
  const report = () =>
    ({ ...base, seq: ++n, kind: "report", origin: "agent", about: "t-1", state: "blocked" }) as Event;
  const lookup = () => ({ ...base, seq: ++n, kind: "ledger.lookup", origin: "agent", query: "q" }) as Event;
  const wake = (...inputs: Event[]) =>
    events.push(...inputs, {
      ...base,
      seq: ++n,
      kind: "delivered",
      seqs: inputs.map((e) => e.seq),
      casmId: "s",
      turn: 2,
    } as Event);
  const count = () => deriveThread(events, "coord", () => null).autonomousWakes;
  wake(stall());
  assert.equal(count(), 0);
  wake(stall(), report());
  assert.equal(count(), 1);
  // A stall signal riding with a lookup does not make the wake free either, even with
  // free lookups left: the mix counts once.
  wake(stall(), lookup());
  assert.equal(count(), 2);
  wake(lookup());
  assert.equal(count(), 2);
});

test("the coordinator's wake body carries a stall signal's text exactly once", () => {
  const start = ev("stall.signal", {
    thread: "coord",
    phase: "start",
    sign: "gate",
    key: "gate:t-1",
    targets: ["t-1"],
    reason: "納品が同じ理由で 12 分止まっています",
  });
  const report = ev("report", { thread: "coord", about: "t-1", state: "blocked", origin: "agent" });
  const events = [start, report];
  const views = new Map([
    ["coord", coord],
    ["t-1", view({ title: "検索の修正" })],
  ]);
  const body = wakeBody("demo", "coord", [start, report], cardsOf(events), views, events);
  const times = (pattern: RegExp) => body.text.match(new RegExp(pattern, "g"))?.length ?? 0;
  assert.equal(times(/詰まりの兆候/), 1);
  assert.equal(times(/帳簿から hub が計算した兆候です/), 1);
  assert.equal(times(/納品が同じ理由で 12 分止まっています/), 1);
  assert.equal(times(new RegExp(`\\[seq ${start.seq}\\]`)), 1);
});
