// An approval that goes back to the coordinator keeps its place in the decision queue, says why,
// and stays out of the counts. Receipts only; no git, no hub.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryState } from "../src/project/delivery-state.ts";
import { awaitsRecheck, decisionPolicy, decisionsOf } from "../src/project/derive.ts";
import { VERIFY_CONFIG_INVALID, verifyConfigInvalid } from "../src/project/verify.ts";
import { holdUnprepared } from "../src/project/decision-ready.ts";
import type { AutonomyPolicy, ProjectConfig } from "../src/project/store.ts";
import { MISSING_UI_IMAGE_REASONS, type Event, type ThreadView } from "../src/project/types.ts";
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
    "作業ブランチが更新されたため、調整役が確認中です。調整役の確認が終わると、承認できるかが決まります",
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

const auto = { ...policy, delivery: { mode: "auto" as const }, authorized: true };
test("only a current automatic failure without a pending retry reaches the person as a stop", () => {
  const verify = { command: ["true"] };
  const config = { verify } as ProjectConfig;
  const check = { about: id, commit: reviewed, commandKey: JSON.stringify(verify.command) };
  const events = [
    review,
    event(2, "delivery.gate", {
      thread: id, origin: "hub", reason: "最新コミットの verify が通過していません",
    }),
  ];
  const result = () => {
    const { view } = queue(events, reviewed);
    const list = decisionsOf(events, [view], { ...auto, verify });
    return holdUnprepared(list, events, [view], config);
  };
  function hidden() {
    assert.deepEqual(result().items, []);
    assert.equal(result().preparing, undefined);
    assert.equal(result().counts.total, 0);
  }
  hidden();
  events.push(event(3, "verify.started", check));
  hidden();
  events.push(event(4, "verify.finished", { about: id, started: 3, ok: false }));
  assert.equal(result().counts.stop, 1);
  events.push(event(5, "verify.retry", check));
  hidden();
  events.push(event(6, "verify.started", check));
  hidden();
  events.push(event(7, "verify.finished", { about: id, started: 6, ok: false, reason: "exit 1" }));
  assert.equal(result().counts.stop, 1);
  assert.match(result().items[0]!.reason, /ホスト検査に失敗.*exit 1/);
  assert.equal(result().preparing, undefined);
  const { view } = queue(events, reviewed);
  assert.equal(decisionsOf(events, [view], { ...auto, verify: { command: ["new"] } }).counts.stop, 0);
  assert.equal(decisionsOf(events, [queue(events, synced).view], { ...auto, verify }).counts.stop, 0);
  events.push(event(8, "verify.started", check));
  events.push(event(9, "verify.finished", { about: id, started: 8, ok: true }));
  hidden();
  const unauthorized = decisionsOf(events, [view], { ...auto, authorized: false });
  assert.match(unauthorized.items[0]!.reason, /設定承認/);
});

test("automatic gates stay visible unless the hub can clear the wait", () => {
  const { view } = queue([review], reviewed);
  const list = (reason: string, screenshot = false) => {
    const gate = event(2, "delivery.gate", { thread: id, origin: "hub", reason });
    return decisionsOf([review, gate], [view], { ...auto, verify: { command: ["true"], screenshot } });
  };
  for (const reason of [
    "中間統合先が指定されています",
    "作業の開始コミットを確認できません",
    "origin が未設定です",
    "作業ブランチにコミットがありません",
    "リモートブランチの先端が作業結果と異なります",
    "worktree に承認後の変更があります",
    "初めて見る停止理由",
    ...MISSING_UI_IMAGE_REASONS,
  ]) assert.equal(list(reason).items[0]?.reason, reason);
  // A gate recorded before the wording changed still counts as waiting for the picture.
  for (const reason of MISSING_UI_IMAGE_REASONS)
    assert.equal(list(reason, true).counts.total, 0);
  for (const reason of ["verify を実行中です", "スレッドの作業完了を待っています", "納品案が変わりました"])
    assert.equal(list(reason).counts.total, 0);
});

test("a verify the hub cannot read stays in the list as a stop that names the setting", () => {
  // Present but unreadable: verifiedFor never passes, so the gate's wait wording would hide it.
  const config = { verify: { command: [] } } as unknown as ProjectConfig;
  const policy = { ...decisionPolicy(config, []), ...auto };
  assert.equal(policy.verify, null);
  assert.equal(policy.verifyInvalid, true);
  const events = [
    review,
    event(2, "delivery.gate", {
      thread: id, origin: "hub", reason: "最新コミットの verify が通過していません",
    }),
  ];
  const { view } = queue(events, reviewed);
  for (const mode of ["auto", "manual"] as const) {
    const list = decisionsOf(events, [view], { ...policy, delivery: { mode } });
    const result = holdUnprepared(list, events, [view], config);
    assert.equal(result.counts.stop, 1, mode);
    assert.equal(result.items[0]?.kind, "stop");
    assert.equal(result.items[0]?.reason, VERIFY_CONFIG_INVALID);
    assert.match(result.items[0]!.reason, /検査の設定.*読めない/);
    assert.equal(result.preparing, undefined);
  }
  // No verify at all is not a setting error, and a readable one keeps the old behavior.
  assert.equal(verifyConfigInvalid({} as ProjectConfig), false);
  assert.equal(verifyConfigInvalid({ verify: { command: ["true"] } } as ProjectConfig), false);
  assert.equal(decisionPolicy({} as ProjectConfig, []).verifyInvalid, false);
  assert.equal(decisionsOf(events, [view], { ...auto, verify: { command: ["true"] } }).counts.total, 0);
  // A thread that is still working is not stopped by the setting.
  const working = decisionsOf(events, [{ ...view, state: "working" }], policy);
  assert.equal(working.counts.stop, 0);
});
