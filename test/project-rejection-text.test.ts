import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBody } from "../src/project/body.ts";
import { handoffNext } from "../src/project/handoff.ts";
import { read } from "../src/project/protocol.ts";
import type { Event } from "../src/project/store.ts";
import {
  coordinatorRejection,
  explainRejection,
  rejectionNotice,
  turnRejectionLines,
} from "../src/project/thread-state.ts";

const line = (value: object): string => `@casm ${JSON.stringify(value)}`;
const reasonOf = (value: object, role: "thread" | "coordinator" = "thread") =>
  read(line(value), role).rejected[0]!.reason;
const review = {
  kind: "thread.reviewed",
  thread: "t-abcdef12",
  head: "a".repeat(40),
  checks: "報告と検査を確認",
};

test("a too long checks names the field, its length and the limit", () => {
  const reason = reasonOf({ ...review, checks: "あ".repeat(412) }, "coordinator");
  assert.equal(reason, "bad checks: length 412 (1-300)");
  const text = coordinatorRejection({
    v: 1,
    seq: 3,
    at: "",
    kind: "protocol.rejected",
    origin: "agent",
    thread: "coord",
    action: "thread.reviewed",
    reason,
  } as Event);
  assert.match(text, /thread\.reviewed の指示は受理されませんでした/);
  assert.match(text, /"checks" は412文字で、上限の300文字を超えています。300文字以内に縮めて/);
});

test("each rejection says which field to fix and how", () => {
  const cases: [object, "thread" | "coordinator", RegExp][] = [
    [{ ...review, checks: " " }, "coordinator", /"checks" が空白だけ/],
    [{ ...review, head: "abc" }, "coordinator", /"head" は3文字で、下限の40文字に足りません/],
    [{ ...review, head: "x".repeat(40) }, "coordinator", /"head" には.*40 桁か 64 桁/],
    [{ kind: "state", state: "done" }, "thread", /"state" には review_ready・blocked・failed/],
    [{ kind: "state", state: "blocked", reason: "a\nb" }, "thread", /"reason" には改行/],
    [{ kind: "post", text: "a​b" }, "thread", /"text" に使えない文字/],
    [{ kind: "post" }, "thread", /必須の "text" がありません/],
    [{ kind: "post", text: "x", extra: 1 }, "thread", /未対応の項目「extra」/],
    [{ kind: "reply", text: "x" }, "thread", /"reply" は作業スレッドでは使えません/],
    [{ kind: "send", to: "t-1", text: "x" }, "thread", /"to" には t- と 16 進数 8 桁/],
    [
      { kind: "memory.propose", topic: "x", op: "append", text: "あ".repeat(1400), why: "w" },
      "thread",
      /"text" は4200バイト（UTF-8）で、上限の4096バイト/,
    ],
    [
      {
        kind: "ask",
        question: "q",
        options: [
          { label: "A（推奨）", consequence: "c" },
          { label: "B", consequence: "c" },
        ],
        recommended: 0,
      },
      "thread",
      /「（推奨）」.*recommended の番号だけ/,
    ],
    [{ kind: "nope" }, "thread", /"kind" が未対応/],
  ];
  for (const [value, role, expected] of cases) {
    const reason = reasonOf(value, role);
    assert.match(explainRejection(reason) ?? "", expected, reason);
  }
  assert.match(explainRejection("not JSON")!, /1 行に収め/);
  assert.match(explainRejection("more than 20 lines in one turn")!, /20 行まで/);
});

test("a thread sees what to fix, legacy codes still read, and Japanese reasons pass through", () => {
  assert.match(rejectionNotice("bad items").text, /"items" は 1〜30 件/);
  assert.match(rejectionNotice("forbidden character").text, /使えない文字/);
  assert.match(rejectionNotice("作業スレッド専用です").text, /作業スレッド専用です。/);
  assert.match(rejectionNotice("something new").text, /書式を確認してください（something new）/);
});

test("every rejected line of the last turn is listed once for the thread", () => {
  const at = { v: 1, at: "", origin: "agent", thread: "t-0123abcd", casmId: "c1" };
  const events = [
    { ...at, seq: 1, kind: "protocol.rejected", turn: 1, reason: "bad checks: blank" },
    { ...at, seq: 2, kind: "protocol.rejected", turn: 2, reason: "missing text" },
    { ...at, seq: 3, kind: "protocol.rejected", turn: 2, reason: "missing text" },
    { ...at, seq: 4, kind: "protocol.rejected", turn: 2, reason: "ask: label carries a hub mark" },
  ] as Event[];
  assert.deepEqual(turnRejectionLines(events, { thread: "t-0123abcd", casmId: "c1", turns: 2 }), [
    '必須の "text" がありません。',
    "質問カード（ask）: 選択肢の名前に「（推奨）」「（閉じた）」は書けません。名前から外し、推奨は recommended の番号だけで示してください。",
  ]);
});

test("a refused handoff close carries the next step", () => {
  assert.match(handoffNext("元は調整役待ちではありません"), /次の一手: thread\.send で元に.*waitFor/);
  assert.match(handoffNext("作業枝に変更が残っています"), /review_ready で納品/);
  assert.match(handoffNext("t-0123abcd に未回答のカードがあります"), /人の回答を待つ/);
  assert.equal(handoffNext("起票待ち"), "起票待ち");
});

test("the overdue coordination check tells how to close a handed-off thread", () => {
  const base = { v: 1, at: "", origin: "agent" as const };
  const all = [
    { ...base, seq: 1, kind: "thread.handoff", thread: "t-0123abcd", from: "coord", to: "t-456789ab" },
  ] as Event[];
  const check = {
    ...base,
    seq: 2,
    origin: "hub",
    kind: "coordination.check",
    thread: "coord",
    targets: ["t-0123abcd"],
  } as Event;
  const views = new Map([
    [
      "t-0123abcd",
      { thread: "t-0123abcd", state: "blocked", undelivered: [], waitFor: "coordinator" } as never,
    ],
  ]);
  const text = eventBody(check, new Map(), views, all).text;
  assert.match(text, /"handedTo":"引き継ぎ先".*「引き継ぎ済み」として閉じて/);
  assert.match(text, /> t-0123abcd 待ち先 coordinator　引き継ぎ先 t-456789ab/);
});
