// What a delivery the hub takes in alone reads as, from the same decision list that decides
// what needs the person, in the web model and the CLI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markAutomaticDeliveries } from "../src/project/auto-delivery.ts";
import { inboxText, threadListText } from "../src/project/render.ts";
import type { Event, ProjectConfig } from "../src/project/store.ts";
import { othersHoldDelivery } from "../src/project/thread-state.ts";
import {
  READ_ONLY_CONFLICT,
  type Card,
  type DeliveryStatus,
  type ThreadView,
} from "../src/project/types.ts";
import { awaitsDeliveryApproval } from "../src/project/web/client/model/cards.ts";
import { awaitsPersonOn } from "../src/project/web/client/model/status.ts";

const at = "2026-12-16T10:00:00+09:00";
const head = "a".repeat(40);
const id = "t-0000000a";

function view(delivery: Partial<DeliveryStatus> = {}, extra: Partial<ThreadView> = {}): ThreadView {
  return {
    thread: id,
    title: "自動で入る案件",
    state: "review_ready",
    role: "thread",
    agent: "codex",
    model: null,
    effort: null,
    casmId: "00000000-0000-4000-8000-00000000000a",
    branch: "casm/0000000a",
    targetRef: null,
    handle: "codex:casm-00000000-0000-4000-8000-00000000000a",
    createdAt: at,
    createdSeq: 1,
    requestSeq: null,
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
    delivery: {
      stage: "review",
      owner: "人",
      label: "未納品（承認待ち）",
      next: "納品案を確認する",
      reason: null,
      head,
      review: { head, at, checks: "報告とテスト" },
      ...delivery,
    },
    ...extra,
  };
}

// The coordinator has not checked it; an automatic delivery does not wait for that.
function unreviewed(extra: Partial<ThreadView>) {
  const v = view({}, extra);
  delete v.delivery!.review;
  return v;
}

const verify = { command: ["true"] };
function config(mode: "auto" | "manual" = "auto"): ProjectConfig {
  return {
    schemaVersion: 1,
    name: "demo",
    repo: "/work/demo",
    createdAt: at,
    coordinator: "codex",
    agents: ["codex"],
    policyRevision: 1,
    delivery: { mode },
    verify,
  } as ProjectConfig;
}

let seq = 0;
function event(kind: string, data: Partial<Event> = {}): Event {
  return { seq: ++seq, at, v: 1, kind, origin: "hub", ...data } as Event;
}
const approved = () =>
  event("policy.changed", {
    origin: "human",
    assurance: "tty",
    policyRevision: 1,
    policy: { delivery: { mode: "auto" } },
  });
const gate = (reason: string) => event("delivery.gate", { thread: id, reason });

function marked(events: Event[], v: ThreadView, mode: "auto" | "manual" = "auto") {
  markAutomaticDeliveries(events, [v], config(mode));
  return v.delivery!;
}

test("a delivery waiting for its own check reads as automatic everywhere", () => {
  const v = view();
  const events = [approved(), gate("最新コミットの verify が通過していません")];
  const delivery = marked(events, v);
  assert.equal(delivery.auto, "検査待ち");
  assert.equal(delivery.label, "自動取り込み待ち（検査待ち）");
  // The web's attention list, tab count and coordinator card all leave it out.
  assert.equal(othersHoldDelivery(delivery), true);
  assert.equal(awaitsPersonOn(v, { state: "review_ready", action: null }), false);
  assert.equal(awaitsDeliveryApproval(v), false);
  // The CLI says the same and keeps the command for delivering by hand.
  assert.match(threadListText([v], "demo"), /自動取り込み待ち（検査待ち）/);
  const inbox = inboxText("demo", [v], events);
  assert.match(inbox, /自動取り込み待ち（検査待ち）/);
  assert.match(inbox, /手で納品するとき: casm thread close demo t-0000000a --verdict adopted/);
  assert.doesNotMatch(inbox, /納品案を確認:/);
});

test("the wait names what the hub is doing", () => {
  const started = event("verify.started", {
    about: id,
    commit: head,
    commandKey: JSON.stringify(verify),
  });
  assert.equal(marked([approved(), gate("verify を実行中です"), started], view()).auto, "検査中");
  assert.equal(marked([approved()], view()).auto, "取り込みの順番待ち");
  assert.equal(
    marked([approved(), gate("未配達の入力があります")], view({}, { state: "working" })).auto,
    "作業の完了待ち",
  );
});

test("what needs the person keeps the approval label", () => {
  const cases: [string, ThreadView, Event[], "auto" | "manual"][] = [
    ["手動の方針", view(), [approved()], "manual"],
    ["自動取り込みの設定が未承認", view(), [], "auto"],
    [
      "納品前確認つき",
      view({}, { deliveryHold: { seq: 1, at, origin: "human", reason: "画面" } }),
      [approved()],
      "auto",
    ],
    ["理由の分からない停止", view(), [approved(), gate("保護パスに変更があります")], "auto"],
    ["拒否された指示行", unreviewed({ rejected: 1 }), [approved()], "auto"],
    ["外部参照", unreviewed({ directTainted: true }), [approved()], "auto"],
    ["停止理由", view({ reason: "push に失敗しました" }), [approved()], "auto"],
    [
      "調整役の再確認",
      view({ recheck: "調整役が確認中です" }),
      [approved(), gate("保護パスに変更があります")],
      "auto",
    ],
    // Without a session the hub refuses it; until then it cannot be called automatic.
    ["作業セッションなし", view({}, { casmId: null }), [approved()], "auto"],
    ["再開の手がかりなし", view({}, { handle: null }), [approved()], "auto"],
  ];
  for (const [name, v, events, mode] of cases) {
    const delivery = marked(events, v, mode);
    assert.equal(delivery.auto, undefined, name);
    assert.doesNotMatch(delivery.label, /自動取り込み待ち/, name);
  }
  // The approval line and the command stay as they were.
  const held = view();
  const events = [approved(), gate("保護パスに変更があります")];
  marked(events, held);
  assert.equal(awaitsDeliveryApproval(held), true);
  assert.match(inboxText("demo", [held], events), /納品案を確認: casm thread close/);
});

function card(proceeding: boolean): Card {
  return {
    card: "c-1",
    seq: 1,
    thread: id,
    question: "どちらにしますか",
    options: [
      { label: "A", consequence: "A にする" },
      { label: "B", consequence: "B にする" },
    ],
    recommended: 0,
    cardSha256: "hash",
    origin: "agent",
    about: null,
    irreversible: false,
    proceeding,
    tainted: false,
    answered: null,
    withdrawn: null,
  };
}

test("a wait on the person reads as such before the hub records a gate", () => {
  const input = { seq: 9, at, v: 1, kind: "message", origin: "human", thread: id } as Event;
  const cases: [ThreadView, string][] = [
    [view({}, { cards: [card(false)] }), "質問の回答待ち"],
    [view({}, { cards: [card(true)] }), "カードの確認待ち"],
    [view({}, { undelivered: [input] }), "入力の配達待ち"],
  ];
  for (const [v, wait] of cases) assert.equal(marked([approved()], v).auto, wait);
});

test("a recheck the decision list no longer shows reads as automatic in the CLI too", () => {
  const v = view({ recheck: "調整役が確認中です" });
  const events = [approved()];
  const delivery = marked(events, v);
  assert.equal(delivery.recheck, undefined);
  assert.equal(delivery.auto, "取り込みの順番待ち");
  assert.match(threadListText([v], "demo"), /自動取り込み待ち（取り込みの順番待ち）/);
  assert.match(inboxText("demo", [v], events), /手で納品するとき:/);
});

test("a conflict left for the coordinator reads as its judgement, not the hub's next pass", () => {
  const deferred = (reason: string) => event("delivery.deferred", { thread: id, reason });
  const capped = deferred("衝突の自動展開が上限に達したため、調整役の判断を待っています");
  assert.equal(marked([approved(), capped], view()).auto, "調整役の判断待ち");
  const readOnly = deferred(READ_ONLY_CONFLICT);
  assert.equal(marked([approved(), readOnly], view()).auto, "調整役の判断待ち");
  // The thread's next turn replaces the deferral.
  const turn = event("turn.finished", { thread: id, status: "done" });
  assert.equal(marked([approved(), capped, turn], view()).auto, "取り込みの順番待ち");
});
