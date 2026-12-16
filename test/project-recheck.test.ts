// An approval that goes back to the coordinator keeps its place in the decision queue, says why,
// and stays out of the counts. Receipts only; no git, no hub.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryState } from "../src/project/delivery-state.ts";
import { awaitsRecheck, decisionsOf } from "../src/project/derive.ts";
import { holdUnprepared, unprepared } from "../src/project/decision-ready.ts";
import type { AutonomyPolicy, ProjectConfig } from "../src/project/store.ts";
import type { Event, ThreadView } from "../src/project/types.ts";
import type { SessionRecord } from "../src/state.ts";
import { event, thread } from "./web-ui/shot-fixture.ts";

const id = "t-12ac34ef";
const reviewed = "a".repeat(40);
const synced = "b".repeat(40);
const policy: AutonomyPolicy = {
  delivery: { mode: "manual" },
  spawnPolicy: "auto",
  autonomousSpawnLimit: 1,
  coordinatorTurns: 10,
};
const review = event(1, "thread.reviewed", {
  thread: id,
  from: "coord",
  head: reviewed,
  checks: "差分と検査を確認しました。",
});
const updating = event(2, "delivery.progress", {
  thread: id,
  origin: "hub",
  stage: "updating",
  plan: { defaultBranch: "main" },
});

function queue(events: Event[], head: string) {
  const view: ThreadView = { ...thread(id, "選択色を見やすくする", "review_ready"), branch: "b" };
  view.delivery = deliveryState(events, { worktree: { head } } as SessionRecord, view.state, false);
  return { view, result: decisionsOf(events, [view], policy) };
}

test("an approval stays in place while the coordinator checks a main sync", () => {
  const before = queue([review], reviewed);
  assert.equal(before.result.items[0]?.kind, "delivery");
  assert.equal(before.result.counts.total, 1);

  const events = [
    review,
    updating,
    event(3, "delivery.progress", {
      thread: id,
      origin: "hub",
      stage: "review",
      mechanicalSync: false,
      syncedFrom: reviewed,
      syncedHead: synced,
    }),
  ];
  const { view, result } = queue(events, synced);
  const text =
    "main を取り込んだため、調整役が確認中です。調整役の確認が終わると、承認できるかが決まります";
  assert.equal(view.delivery?.recheck, text);
  const [item] = result.items;
  assert.equal(item?.id, before.result.items[0]?.id);
  assert.ok(item?.kind === "delivery");
  assert.equal(item.recheck, text);
  assert.equal(item.reason, text);
  assert.deepEqual(result.counts, { ask: 0, delivery: 0, stop: 0, total: 0, rechecking: 1 });
});

test("the reason follows what moved the branch", () => {
  const turn = (seq: number) =>
    event(seq, "turn.finished", { thread: id, origin: "hub", status: "done" });
  const moved = queue([review, turn(2)], synced);
  assert.equal(
    moved.view.delivery?.recheck,
    "作業枝が更新されたため、調整役が確認中です。調整役の確認が終わると、承認できるかが決まります",
  );
  const conflict = event(3, "delivery.progress", {
    thread: id,
    origin: "hub",
    stage: "conflict",
    head: reviewed,
  });
  const resolved = queue([review, updating, conflict, turn(4)], synced);
  assert.equal(
    resolved.view.delivery?.recheck,
    "main との衝突を解消したため、調整役が確認中です。調整役の確認が終わると、承認できるかが決まります",
  );
  const approved = event(3, "delivery.approved", { thread: id, origin: "hub", plan: {} });
  const invalidated = event(4, "delivery.progress", {
    thread: id,
    origin: "hub",
    stage: "review",
    mechanicalSync: false,
    invalidated: true,
    reason: "統合結果が承認した変更と異なります",
  });
  // The stop says it first; once the worker reports again, it is the coordinator's turn.
  const stopped = queue([review, updating, approved, invalidated], synced);
  assert.equal(stopped.result.items[0]?.kind, "stop");
  const back = queue([review, updating, approved, invalidated, turn(5)], synced);
  assert.equal(
    back.view.delivery?.recheck,
    "取り込みで承認した変更と違いが出たため、調整役が確認中です。調整役の確認が終わると、承認できるかが決まります",
  );
  assert.equal(back.result.counts.rechecking, 1);
});

test("a branch nobody reviewed yet stays out of the queue", () => {
  const { view, result } = queue([], reviewed);
  assert.equal(view.delivery?.recheck, undefined);
  assert.equal(result.items.length, 0);
});

test("a recheck shows only where the person would approve; the hub takes the rest", () => {
  const turn = event(3, "turn.finished", { thread: id, origin: "hub", status: "done" });
  const moved = queue([review, turn], synced).view;
  assert.ok(moved.delivery?.recheck);
  const auto: AutonomyPolicy = { ...policy, delivery: { mode: "auto" } };
  assert.equal(awaitsRecheck(moved, policy, undefined), true);
  assert.equal(awaitsRecheck(moved, auto, undefined), false);
  assert.equal(awaitsRecheck(moved, auto, { reason: "保護パスに変更があります" }), true);
  const held = {
    ...moved,
    deliveryHold: { seq: 1, at: "", origin: "human" as const, reason: null },
  };
  assert.equal(awaitsRecheck(held, auto, undefined), true);
  assert.equal(awaitsRecheck({ ...moved, state: "working" }, policy, undefined), false);
  assert.equal(decisionsOf([review, turn], [moved], auto).items.length, 0);
});

test("an automatic check never counts as preparing or as an approval after it passes", () => {
  const auto = { ...policy, delivery: { mode: "auto" as const }, authorized: true };
  const config = { verify: { command: ["true"] } } as ProjectConfig;
  const events = [
    event(1, "delivery.gate", {
      thread: id, origin: "hub", reason: "最新コミットの verify が通過していません",
    }),
    event(2, "verify.started", {
      about: id, commit: reviewed, commandKey: JSON.stringify(["true"]),
    }),
    event(3, "verify.finished", { about: id, started: 2, ok: false }),
    event(4, "verify.started", {
      about: id, commit: reviewed, commandKey: JSON.stringify(["true"]),
    }),
    event(5, "verify.finished", { about: id, started: 4, ok: true }),
    { ...review, seq: 6 },
  ];
  for (const history of [[...events.slice(0, 3), events[5]!], events]) {
    const { view } = queue(history, reviewed);
    assert.ok(view.delivery?.review);
    assert.equal(unprepared(history, view, config) === null, history === events);
    const result = holdUnprepared(decisionsOf(history, [view], auto), history, [view], config);
    assert.equal(result.counts.total, 0);
    assert.equal(result.preparing, undefined);
    assert.deepEqual(result.items, []);
  }
  const { view } = queue(events, reviewed);
  for (const reason of ["中間統合先が指定されています", "作業の開始コミットを確認できません"]) {
    const gate = event(7, "delivery.gate", { thread: id, origin: "hub", reason });
    assert.equal(decisionsOf([...events, gate], [view], auto).items[0]?.reason, reason);
  }
  const unauthorized = decisionsOf(events, [view], { ...auto, authorized: false });
  assert.match(unauthorized.items[0]!.reason, /設定承認/);
});
