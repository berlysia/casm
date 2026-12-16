import assert from "node:assert/strict";
import { test } from "node:test";
import { wakeBody } from "../src/project/body.ts";
import { automaticBlock, cardsOf, deriveThread, KNOWN } from "../src/project/derive.ts";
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
  // The coordinator answers the person, so the stall start is the only input of the next wake.
  box.setResult('@casm {"kind":"reply","text":"了解"}');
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
  assert.equal(times(/イベントログから hub が計算した兆候です/), 1);
  assert.equal(times(/納品が同じ理由で 12 分止まっています/), 1);
  assert.equal(times(new RegExp(`\\[seq ${start.seq}\\]`)), 1);
});

test("a delivery gate whose check is queued or running is a proper wait, counted from its end", () => {
  const gate = ev("delivery.gate", { thread: "t-1", reason: "最新コミットの verify が通過していません" }, 0);
  const waiting = ev("verify.waiting", { thread: "coord", about: "t-1", reason: "ほかの検査の終了待ち" }, 0);
  const views = [coord, view({})];
  // Queued for the host check slot (the shape of the 10-minute signs during check queues).
  assert.deepEqual(detectStalls([gate, waiting], views, T0 + 30 * 60_000), []);
  const started = ev("verify.started", { thread: "coord", about: "t-1" }, 31);
  assert.deepEqual(detectStalls([gate, waiting, started], views, T0 + 40 * 60_000), []);
  // The check ended without lifting the gate: count from its end, not from the gate.
  const finished = ev("verify.finished", { thread: "coord", about: "t-1", started: started.seq, ok: false }, 42);
  const all = [gate, waiting, started, finished];
  assert.deepEqual(detectStalls(all, views, T0 + 50 * 60_000), []);
  const [sign] = detectStalls(all, views, T0 + 53 * 60_000);
  assert.equal(sign?.key, "gate:t-1");
  assert.match(sign!.reason, /11 分止まっています/);
});

test("a thread blocked on the hub's sync is a sign with the way out; a screenshot wait is not", () => {
  // The shape of a worker that could not merge main and waits for the hub to do it.
  const declare = (waitFor: string, reason: string) =>
    ev("state", { thread: "t-1", origin: "agent", casmId: "c-1", turn: 2, state: "blocked", waitFor, reason }, 0);
  const sync = "隔離環境では ORIG_HEAD を更新できず、hub による main の同期と衝突の展開を待っています";
  const toHub = declare("hub", sync);
  const blocked = (waitFor: string, reason: string, fields: Partial<ThreadView> = {}) =>
    view({ state: "blocked", waitFor, reason, turns: 2, ...fields });
  assert.deepEqual(detectStalls([toHub], [coord, blocked("hub", sync)], T0 + 4 * 60_000), []);
  const [sign] = detectStalls([toHub], [coord, blocked("hub", sync)], T0 + 6 * 60_000);
  assert.equal(sign?.sign, "hub_wait");
  assert.equal(sign?.key, `hub_wait:t-1:${toHub.seq}`);
  assert.match(sign!.reason, /review_ready の案件だけ/);
  // The way out follows the build: thread.sync where the hub knows it, a fresh report otherwise.
  const next = KNOWN.has("thread.sync")
    ? /次の操作: thread\.sync で t-1 へのデフォルトブランチの取り込みを hub に一度だけ頼む/
    : /次の操作: thread\.send で、作業ブランチを変えずに state review_ready/;
  assert.match(sign!.reason, next);
  // The same wait named as the coordinator's, but about the hub's sync.
  const toCoord = declare("coordinator", "Git の管理領域への書き込みが拒否されたため、hub による main の同期を待っています");
  const coordWait = blocked("coordinator", String(toCoord.reason));
  assert.equal(detectStalls([toCoord], [coord, coordWait], T0 + 6 * 60_000)[0]?.sign, "hub_wait");
  // Proper waits: the coordinator's judgment, input already queued, a conflict being expanded,
  // a screenshot the hub was asked for.
  const judge = declare("coordinator", "調整役の判断待ち");
  assert.deepEqual(detectStalls([judge], [coord, blocked("coordinator", "調整役の判断待ち")], T0 + 60 * 60_000), []);
  const queued = blocked("hub", sync, { undelivered: [ev("message", { thread: "t-1" })] });
  assert.deepEqual(detectStalls([toHub], [coord, queued], T0 + 60 * 60_000), []);
  const stage = { stage: "conflict" as const, label: "", next: "", owner: "hub", reason: null };
  assert.deepEqual(detectStalls([toHub], [coord, blocked("hub", sync, { delivery: stage })], T0 + 60 * 60_000), []);
  const shot = declare("hub", "撮影待ち");
  const request = ev("preview.requested", { thread: "t-1", origin: "agent", casmId: "c-1", turn: 2 }, 0);
  const shooting = blocked("hub", "撮影待ち");
  assert.deepEqual(detectStalls([shot, request], [coord, shooting], T0 + 60 * 60_000), []);
  // Once the screenshot is back and nothing else comes, the hub has nothing left to do.
  const done = ev("preview.finished", { thread: "t-1", request: request.seq, ok: true }, 1);
  const [after] = detectStalls([shot, request, done], [coord, shooting], T0 + 60 * 60_000);
  assert.equal(after?.sign, "hub_wait");
  assert.match(after!.reason, /途中撮影だけ/);
});

test("a reply to the coordinator with posts only and no state is a sign carrying the answer", () => {
  // The shape of a check the coordinator asked for, answered by a post, the turn ending idle.
  const ask = ev("message", { thread: "t-1", origin: "agent", from: "coord", text: "集計を確かめて" }, 0);
  const delivered = ev("delivered", { thread: "t-1", casmId: "c-1", turn: 3, seqs: [ask.seq] }, 0);
  const post = ev("post", { thread: "t-1", origin: "agent", casmId: "c-1", turn: 3, text: "承認 N に自動の案件が残ります。derive.ts の除外が原因です" }, 1);
  const finished = ev("turn.finished", { thread: "t-1", casmId: "c-1", turn: 3, status: "done" }, 1);
  const idle = view({ state: "idle", turns: 3 });
  const events = [ask, delivered, post, finished];
  assert.deepEqual(detectStalls(events, [coord, idle], T0 + 2 * 60_000), []);
  const [sign] = detectStalls(events, [coord, idle], T0 + 4 * 60_000);
  assert.equal(sign?.sign, "reply");
  assert.equal(sign?.key, "reply:t-1:c-1:3");
  assert.match(sign!.reason, /最後の post: 「承認 N に自動の案件が残ります。derive\.ts の除外が原因です」/);
  assert.match(sign!.reason, /次の操作:/);
  // A turn that declared a state is reported; a notice needs no answer; queued input wakes it.
  const declared = ev("state", { thread: "t-1", origin: "agent", casmId: "c-1", turn: 3, state: "review_ready" }, 1);
  assert.deepEqual(detectStalls([...events, declared], [coord, idle], T0 + 60 * 60_000), []);
  const notice = { ...ask, notice: true } as Event;
  assert.deepEqual(detectStalls([notice, delivered, post, finished], [coord, idle], T0 + 60 * 60_000), []);
  const fromThread = { ...ask, from: "t-2" } as Event;
  assert.deepEqual(detectStalls([fromThread, delivered, post, finished], [coord, idle], T0 + 60 * 60_000), []);
  const queued = view({ state: "idle", turns: 3, undelivered: [ev("message", { thread: "t-1" })] });
  assert.deepEqual(detectStalls(events, [coord, queued], T0 + 60 * 60_000), []);
});

test("a waiting thread whose after target went idle without a state is a sign", () => {
  const h = (c: string) => c.repeat(40);
  const target = (turn: number, head: string, min: number) =>
    ev("turn.finished", { thread: "t-1", casmId: "c-1", turn, status: "done", head }, min);
  const waiter = view({ thread: "t-2", casmId: null, state: "waiting", after: ["t-1"], turns: 0 });
  // The target never declared a state: nobody moves it, and t-2 never starts.
  const idle = view({ state: "idle", turns: 1 });
  const bare = [target(1, h("a"), 0)];
  assert.deepEqual(detectStalls(bare, [coord, idle, waiter], T0 + 60_000), []);
  const [sign] = detectStalls(bare, [coord, idle, waiter], T0 + 3 * 60_000);
  assert.equal(sign?.sign, "after");
  assert.deepEqual(sign?.targets, ["t-2", "t-1"]);
  assert.match(sign!.reason, /t-2 は t-1 が review_ready か完了になるのを待って始まりません/);
  // It reported review_ready, then only answered a message on the same head: t-2 starts on it.
  const ready = ev("state", { thread: "t-1", origin: "agent", casmId: "c-1", turn: 1, state: "review_ready" }, 0);
  const standing = [ready, target(1, h("a"), 0), target(2, h("a"), 1)];
  const answered = view({ state: "idle", turns: 2 });
  assert.deepEqual(detectStalls(standing, [coord, answered, waiter], T0 + 60 * 60_000), []);
  // After that report the branch moved without a new state: stuck again.
  const moved = [ready, target(1, h("a"), 0), target(2, h("b"), 1)];
  assert.equal(detectStalls(moved, [coord, answered, waiter], T0 + 60 * 60_000)[0]?.sign, "after");
  // Proper waits: the target still works or waits on a person.
  const working = view({ state: "working", turns: 1 });
  assert.deepEqual(detectStalls(bare, [coord, working, waiter], T0 + 60 * 60_000), []);
  const onPerson = view({ state: "blocked", waitFor: "human", turns: 1 });
  assert.deepEqual(detectStalls(bare, [coord, onPerson, waiter], T0 + 60 * 60_000), []);
});

test("a thread.sync the hub dropped or never took is a sign; a handled one is not", () => {
  // Read from the raw ledger, so this holds whether or not this build lists the kind.
  const request = ev("thread.sync", { thread: "t-1", origin: "agent", from: "coord", worker: "c-1", workerTurn: 2, head: "a".repeat(40) }, 0);
  const waiting = view({ state: "blocked", waitFor: "coordinator", reason: "取り込めません", turns: 2 });
  // Still in place and unhandled: a sign only after a while.
  assert.deepEqual(detectStalls([request], [coord, waiting], T0 + 4 * 60_000), []);
  const [late] = detectStalls([request], [coord, waiting], T0 + 6 * 60_000);
  assert.equal(late?.key, `sync:t-1:${request.seq}`);
  assert.match(late!.reason, /6 分たっても処理されていません/);
  // The conditions broke before the hub took it: the hub skips it without a word.
  const moved = view({ state: "blocked", waitFor: "coordinator", turns: 3 });
  const [skipped] = detectStalls([request], [coord, moved], T0 + 3 * 60_000);
  assert.match(skipped!.reason, /担当のターンが進みました。担当には何も届いていません/);
  const queued = view({ state: "blocked", waitFor: "coordinator", turns: 2, undelivered: [ev("message", { thread: "t-1" })] });
  assert.match(detectStalls([request], [coord, queued], T0 + 3 * 60_000)[0]!.reason, /未配達の発言/);
  const progress = ev("delivery.progress", { thread: "t-1", stage: "review" }, 1);
  assert.match(detectStalls([request, progress], [coord, waiting], T0 + 3 * 60_000)[0]!.reason, /納品の状況が記録/);
  // Handled (any receipt naming the request), superseded by review_ready, or closed: no sign.
  const receipt = ev("message", { thread: "t-1", from: "coord", syncRequest: request.seq, text: "取り込みました" }, 1);
  assert.deepEqual(detectStalls([request, receipt], [coord, moved], T0 + 60 * 60_000), []);
  assert.deepEqual(detectStalls([request], [coord, view({ state: "review_ready", turns: 3 })], T0 + 60 * 60_000), []);
  assert.deepEqual(detectStalls([request], [coord, view({ state: "done", turns: 3 })], T0 + 60 * 60_000), []);
});
