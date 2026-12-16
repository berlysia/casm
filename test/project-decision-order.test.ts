import assert from "node:assert/strict";
import { test } from "node:test";
import { holdUnprepared, STALLED_MS, unprepared } from "../src/project/decision-ready.ts";
import { orderApprovals } from "../src/project/delivery-order.ts";
import type { Event, ProjectConfig } from "../src/project/store.ts";
import type { DecisionsResponse, DeliveryPlan, ThreadView } from "../src/project/types.ts";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const AT = "2026-12-16T00:00:00.000Z";

let seq = 0;
function event(fields: Record<string, unknown>): Event {
  return { seq: ++seq, at: AT, origin: "hub", ...fields } as unknown as Event;
}

function view(thread: string, fields: Partial<ThreadView> = {}): ThreadView {
  return {
    thread,
    title: thread,
    state: "review_ready",
    casmId: "id-" + thread,
    turns: 1,
    after: [],
    deliveryHold: null,
    delivery: { stage: "review", head: HEAD },
    ...fields,
  } as unknown as ThreadView;
}

const verify = { verify: { command: ["true"] } } as unknown as ProjectConfig;
const plain = {} as ProjectConfig;

function started(thread: string, commit: string, fields: Record<string, unknown> = {}) {
  return event({
    kind: "verify.started",
    thread: "coord",
    about: thread,
    commit,
    command: "true",
    commandKey: JSON.stringify(["true"]),
    ...fields,
  });
}

test("an approval is prepared once the host check passed on the head it would approve", () => {
  const thread = "t-11111111";
  const v = view(thread);
  assert.equal(unprepared([], v, plain), null, "no check configured, nothing to wait for");
  assert.equal(unprepared([], v, verify), "最新の作業ブランチのホスト検査を待っています");
  const waiting = event({ kind: "verify.waiting", thread: "coord", about: thread });
  assert.equal(unprepared([waiting], v, verify), "ホスト検査の順番待ちです");
  const run = started(thread, HEAD);
  assert.equal(unprepared([waiting, run], v, verify), "ホスト検査を実行中です");
  const failed = event({ kind: "verify.finished", about: thread, started: run.seq, ok: false, reason: "exit 1" });
  assert.equal(unprepared([run, failed], v, verify), "ホスト検査に失敗しました（exit 1）");
  const old = started(thread, OLD);
  const oldPass = event({ kind: "verify.finished", about: thread, started: old.seq, ok: true });
  assert.equal(unprepared([old, oldPass], v, verify), "最新の作業ブランチのホスト検査を待っています");
  const again = started(thread, HEAD);
  const pass = event({ kind: "verify.finished", about: thread, started: again.seq, ok: true });
  assert.equal(unprepared([run, failed, again, pass], v, verify), null);
});

test("work that read outside sources is not held for the check it gets after approval", () => {
  const thread = "t-22222222";
  const skipped = event({
    kind: "verify.skipped",
    thread: "coord",
    about: thread,
    commit: HEAD,
    reason: "外部資料を参照したため、納品案の承認後にホストで検査します",
  });
  assert.equal(unprepared([skipped], view(thread, { directTainted: true }), verify), null);
  // Before the hub has written its skip record too, and with an older check on the branch.
  const old = started(thread, OLD);
  assert.equal(unprepared([old], view(thread, { directTainted: true }), verify), null);
  assert.equal(unprepared([], view(thread, { directTainted: true }), verify), null);
});

test("a check that takes screenshots counts once its picture is on the shelf", () => {
  const thread = "t-77777777";
  const shots = { verify: { command: ["true"], screenshot: true } } as unknown as ProjectConfig;
  const run = started(thread, HEAD, {
    commandKey: JSON.stringify({ command: ["true"], screenshot: true }),
  });
  const pass = event({ kind: "verify.finished", about: thread, started: run.seq, ok: true });
  assert.equal(unprepared([run, pass], view(thread), shots), "検査で撮影した画像が保存されていません");
  const put = event({
    kind: "file.put",
    thread,
    path: thread + "/verify-" + run.seq + ".png",
    started: run.seq,
    commit: HEAD,
  });
  assert.equal(unprepared([run, pass, put], view(thread), shots), null);
  // A picture from an earlier check does not stand for this one.
  const before = started(thread, OLD, {
    commandKey: JSON.stringify({ command: ["true"], screenshot: true }),
  });
  const oldPut = event({ kind: "file.put", thread, path: "x.png", started: before.seq });
  const again = started(thread, HEAD, {
    commandKey: JSON.stringify({ command: ["true"], screenshot: true }),
  });
  const passed = event({ kind: "verify.finished", about: thread, started: again.seq, ok: true });
  assert.equal(
    unprepared([before, oldPut, again, passed], view(thread), shots),
    "検査で撮影した画像が保存されていません",
  );
});

test("held work waits for its independent check before it reaches the person", () => {
  const thread = "t-33333333";
  const held = view(thread, {
    deliveryHold: { seq: 1, at: AT, origin: "human", reason: "配色" },
  } as Partial<ThreadView>);
  assert.equal(unprepared([], held, plain), "独立した点検が未手配");
  const request = event({ kind: "thread.requested", workKind: "review", after: [thread] });
  const created = event({ kind: "thread.created", thread: "t-44444444", requestSeq: request.seq });
  assert.equal(unprepared([request, created], held, plain), "独立した点検の結果待ち（t-44444444）");
  const done = event({ kind: "report", thread: "coord", about: "t-44444444", state: "review_ready" });
  assert.equal(unprepared([request, created, done], held, plain), null);
});

test("unprepared approvals leave the list, the counts and say why once stalled", () => {
  const ready = view("t-55555555");
  const waiting = view("t-66666666", { title: "検査待ちの作業" });
  const pass = started(ready.thread, HEAD);
  const events = [
    pass,
    event({ kind: "verify.finished", about: ready.thread, started: pass.seq, ok: true }),
    event({ kind: "verify.waiting", thread: "coord", about: waiting.thread }),
  ];
  const delivery = (v: ThreadView) => ({
    kind: "delivery" as const,
    id: "delivery:" + v.thread,
    thread: v.thread,
    title: v.title,
    reason: "",
    stage: "review",
  });
  const result: DecisionsResponse = {
    items: [delivery(ready), delivery(waiting)],
    counts: { ask: 0, delivery: 2, stop: 0, total: 2, rechecking: 0 },
    cursor: 3,
  };
  const now = Date.parse(AT);
  const fresh = holdUnprepared(result, events, [ready, waiting], verify, now);
  assert.deepEqual(
    fresh.items.map((item) => item.thread),
    [ready.thread],
  );
  assert.deepEqual(fresh.counts, {
    ask: 0,
    delivery: 1,
    stop: 0,
    total: 1,
    rechecking: 0,
    preparing: 1,
  });
  assert.deepEqual(fresh.preparing, [
    {
      thread: waiting.thread,
      title: "検査待ちの作業",
      reason: "ホスト検査の順番待ちです",
      since: AT,
      stalled: false,
    },
  ]);
  assert.equal(
    holdUnprepared(result, events, [ready, waiting], verify, now + STALLED_MS).preparing?.[0]
      ?.stalled,
    true,
  );
  assert.equal(holdUnprepared(result, events, [ready, waiting], plain, now), result);
});

test("approved deliveries go in the order that leaves the least to redo", () => {
  const plan = (head: string) => ({ head, repo: "/r", target: "main" }) as DeliveryPlan;
  const approval = (thread: string) =>
    event({ kind: "delivery.approved", thread, plan: plan(thread) });
  const a = approval("t-aaaaaaaa");
  const b = approval("t-bbbbbbbb");
  const c = approval("t-cccccccc");
  const files: Record<string, string[] | null> = {
    "t-aaaaaaaa": ["src/x.ts", "src/y.ts"],
    "t-bbbbbbbb": ["src/x.ts"],
    "t-cccccccc": ["src/y.ts"],
  };
  const changed = (p: DeliveryPlan) => files[p.head] ?? null;
  const views = [view("t-aaaaaaaa"), view("t-bbbbbbbb"), view("t-cccccccc")];
  // a overlaps both others, so it goes last; b and c keep their receipt order.
  assert.deepEqual(
    orderApprovals([a, b, c], [a, b, c], views, changed).map((e) => e.thread),
    ["t-bbbbbbbb", "t-cccccccc", "t-aaaaaaaa"],
  );
  // Work another thread waits to see delivered goes first, overlap or not.
  const waiter = view("t-dddddddd", {
    state: "waiting",
    waitDelivery: true,
    after: ["t-aaaaaaaa"],
  });
  assert.deepEqual(
    orderApprovals([a, b, c], [a, b, c], [...views, waiter], changed).map((e) => e.thread),
    ["t-aaaaaaaa", "t-bbbbbbbb", "t-cccccccc"],
  );
  // Dependants that need only the report, or already run, finished or reported, do not wait.
  for (const fields of [
    { state: "waiting" },
    { state: "working", waitDelivery: true },
    { state: "review_ready", waitDelivery: true },
    { state: "done", waitDelivery: true },
  ] as Partial<ThreadView>[]) {
    const other = view("t-dddddddd", { ...fields, after: ["t-aaaaaaaa"] });
    assert.equal(
      orderApprovals([a, b, c], [a, b, c], [...views, other], changed)[0],
      b,
      JSON.stringify(fields),
    );
  }
  // b waits to see delivered goes ahead of a that only names a reporting dependant.
  const reporting = view("t-eeeeeeee", { state: "review_ready", after: ["t-aaaaaaaa"] });
  const blocked = view("t-ffffffff", {
    state: "waiting",
    waitDelivery: true,
    after: ["t-bbbbbbbb"],
  });
  assert.equal(
    orderApprovals([a, b, c], [a, b, c], [...views, reporting, blocked], changed)[0],
    b,
  );
  // Overlaps count only within one destination: a to another branch overlaps nothing here.
  const elsewhere = event({
    kind: "delivery.approved",
    thread: "t-aaaaaaaa",
    plan: { ...plan("t-aaaaaaaa"), target: "release" },
  });
  assert.deepEqual(
    orderApprovals([elsewhere, b, c], [elsewhere, b, c], views, changed).map((e) => e.thread),
    ["t-aaaaaaaa", "t-bbbbbbbb", "t-cccccccc"],
  );
  // An approval under way keeps its place.
  const moving = event({ kind: "delivery.progress", thread: "t-aaaaaaaa", stage: "checks" });
  assert.equal(orderApprovals([a, b, c, moving], [a, b, c], views, changed)[0], a);
  // Unknown files count as no overlap.
  assert.deepEqual(
    orderApprovals([a, b], [a, b], views, () => null).map((e) => e.thread),
    ["t-aaaaaaaa", "t-bbbbbbbb"],
  );
});
