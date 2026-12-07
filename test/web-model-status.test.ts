import assert from "node:assert/strict";
import { test } from "node:test";
import type { Card, ThreadView } from "../src/project/derive.ts";
import type { VerifyView } from "../src/project/verify.ts";
import {
  cardOptions,
  isCardAnswerable,
  openCardsOf,
} from "../src/project/web/client/model/cards.ts";
import {
  ATTENTION_STATES,
  stateLabel,
  stateRank,
  VERDICTS,
  verdictLabel,
  workerThreads,
} from "../src/project/web/client/model/status.ts";
import { verifySummary } from "../src/project/web/client/model/verify.ts";

test("thread states have Japanese labels and attention ranks, with an unknown-state fallback", () => {
  const expected = [
    ["blocked", "回答待ち"],
    ["review_ready", "確認待ち"],
    ["failed", "失敗"],
    ["paused", "一時停止"],
    ["working", "作業中"],
    ["waiting", "依存待ち"],
    ["idle", "待機中"],
    ["done", "完了"],
  ] as const;
  for (const [rank, [state, label]] of expected.entries()) {
    assert.equal(stateLabel(state), label);
    assert.equal(stateRank(state), rank);
    assert.equal(ATTENTION_STATES.has(state), rank < 4);
  }
  assert.equal(stateLabel("starting"), "starting");
  assert.equal(stateRank("starting"), 8);
});

function worker(thread: string, state: ThreadView["state"], createdSeq: number | null) {
  return { thread, role: "thread" as const, state, createdSeq };
}

test("worker threads exclude the coordinator and sort by state then newest creation", () => {
  const input = [
    worker("done", "done", 9),
    worker("older", "blocked", 3),
    worker("coord", "blocked", 5),
    worker("unrecorded", "blocked", null),
    worker("newer", "blocked", 6),
    worker("busy", "working", 7),
    { ...worker("other-coordinator", "blocked", 100), role: "coordinator" as const },
  ];
  assert.deepEqual(
    workerThreads(input).map((t) => t.thread),
    ["newer", "older", "unrecorded", "busy", "done"],
  );
  assert.equal(input[0]?.thread, "done");
});

test("close verdicts keep their Japanese labels and identifier; missing and future values fall back", () => {
  assert.deepEqual(
    VERDICTS.map(({ id, label }) => [id, label]),
    [
      ["adopted", "採用"],
      ["patched", "修正して採用"],
      ["redone", "やり直し"],
      ["discarded", "破棄"],
    ],
  );
  assert.equal(verdictLabel("patched"), "修正して採用（patched）");
  assert.equal(verdictLabel("future"), "future");
  assert.equal(verdictLabel(null), "記録なし");
});

const question: Card = {
  card: "c-4",
  seq: 4,
  thread: "worker",
  question: "どちらにしますか？",
  options: [
    { label: "続ける", consequence: "作業する" },
    { label: "待つ", consequence: "待機する" },
  ],
  recommended: 0,
  answered: null,
  withdrawn: null,
  about: null,
  origin: "agent",
  tainted: false,
  cardSha256: "hash",
};
const answer = { option: 2, seq: 5, at: "2026-12-07T08:00:00Z", label: "待つ" };

test("recommendations use zero-based indexes and the choice displayed and sent is one-based", () => {
  assert.deepEqual(cardOptions({ ...question, answered: answer }), [
    { label: "続ける", consequence: "作業する", number: 1, recommended: true, chosen: false },
    { label: "待つ", consequence: "待機する", number: 2, recommended: false, chosen: true },
  ]);
  assert.deepEqual(
    cardOptions({ ...question, recommended: 1 }).map((option) => option.recommended),
    [false, true],
  );
  assert.ok(
    cardOptions({ ...question, recommended: null }).every(
      (option) => !option.recommended && !option.chosen,
    ),
  );
});

test("answered and withdrawn cards stay closed, as do cards on done or failed owners", () => {
  const cards = [question, { ...question, answered: answer }, { ...question, withdrawn: 7 }];
  assert.deepEqual(openCardsOf({ state: "blocked", cards }), [question]);
  assert.deepEqual(openCardsOf({ state: "done", cards }), []);
  assert.deepEqual(openCardsOf({ state: "failed", cards }), []);
  assert.equal(isCardAnswerable(question, { state: "paused" }), true);
});

test("the verification line uses the current result, short commit and optional output", () => {
  const verify: VerifyView = {
    state: "running",
    command: "pnpm test",
    commit: "abc12345",
    exitCode: null,
    reason: null,
    tail: null,
    seq: 1,
    at: answer.at,
  };
  const summary = (change: Partial<VerifyView>) =>
    verifySummary({ verify: { ...verify, ...change }, verifyCommand: "configured test" });
  assert.equal(verifySummary({ verify: null, verifyCommand: null }), null);
  assert.deepEqual(verifySummary({ verify: null, verifyCommand: "x".repeat(50) }), {
    tone: "pending",
    text: `確認待ち　${"x".repeat(48)}…`,
  });
  assert.deepEqual(summary({}), { tone: "pending", text: "確認中　pnpm test（abc1234）" });
  assert.deepEqual(summary({ state: "passed" }), {
    tone: "ok",
    text: "確認 通過　pnpm test（abc1234）",
  });
  assert.deepEqual(summary({ state: "skipped", reason: "外を読んだ" }), {
    tone: "pending",
    text: "確認 未実行　外を読んだ",
  });
  assert.deepEqual(
    summary({ state: "failed", exitCode: 1, reason: "check failed", tail: "failure output" }),
    {
      tone: "failed",
      text: "確認 失敗　pnpm test（abc1234）　exit 1　check failed",
      tail: "failure output",
    },
  );
});
