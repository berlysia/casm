import { describePlan, type DeliveryPlan } from "../src/project/types.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Card, ThreadView } from "../src/project/derive.ts";
import type { VerifyView } from "../src/project/verify.ts";
import type {
  DiagnosticsResponse,
  InboxResponse,
  ThreadDisplay,
} from "../src/project/web/types.ts";
import {
  answerLabel,
  cardNote,
  cardOptions,
  isCardAnswerable,
  openCardsOf,
  takesText,
} from "../src/project/web/client/model/cards.ts";
import {
  autoWaitOf,
  describeWebPlan,
  canQueueAutomaticDelivery,
  resolutionScopes,
} from "../src/project/web/client/model/delivery.ts";
import { diagnosticFor } from "../src/project/web/client/model/diagnostics.ts";
import {
  ATTENTION_STATES,
  awaitsPerson,
  awaitsPersonOn,
  displayLabel,
  displayRank,
  stateLabel,
  stateRank,
  VERDICTS,
  verdictLabel,
  workerThreads,
} from "../src/project/web/client/model/status.ts";
import { verifySummary } from "../src/project/web/client/model/verify.ts";

test("only legacy accounts point readers to the focus", () => {
  const mixed = resolutionScopes({
    reason: "external",
    gained: "編集者も共有できる",
    lost: "なし",
    reviewerFocus: true,
  });
  assert.deepEqual(
    mixed.groups.map((group) => group.name),
    ["権限や操作の変化", "外部参照の内容"],
  );
  assert.deepEqual(mixed.groups[1]!.boxes, [
    ["読んだ資料", undefined],
    ["使った箇所", undefined],
  ]);
  assert.equal(mixed.missing, "この欄への記載なし");
  for (const reason of ["authority", "external"] as const) {
    assert.equal(
      resolutionScopes({ reason, reviewerFocus: true }).missing,
      "欄を分けた記載なし。上の注意点に点検役の説明があります",
    );
  }
  assert.equal(resolutionScopes({ reason: "authority" }).missing, "点検役の記載なし");
});

test("thread states have Japanese labels and attention ranks, with an unknown-state fallback", () => {
  const expected = [
    ["blocked", "停止中"],
    ["review_ready", "確認待ち"],
    ["failed", "失敗"],
    ["paused", "一時停止"],
    ["working", "作業中"],
    ["waiting", "開始待ち"],
    ["idle", "待機中"],
    ["done", "完了"],
  ] as const;
  for (const [rank, [state, label]] of expected.entries()) {
    assert.equal(stateLabel(state), label);
    assert.equal(stateRank(state), rank);
    assert.equal(ATTENTION_STATES.has(state), rank > 0 && rank < 4);
  }
  assert.equal(stateLabel("starting"), "starting");
  assert.equal(stateRank("starting"), 8);
});

function worker(thread: string, state: ThreadView["state"], createdSeq: number | null) {
  return { thread, role: "thread" as const, state, createdSeq };
}

const at = (owner: string | null) => ({
  delivery: owner === null ? undefined : ({ owner } as ThreadView["delivery"]),
});

test("a finished worktree waits on the person only once nobody else holds its delivery", () => {
  const ready = { state: "review_ready", action: null } as const;
  // The coordinator has yet to check the plan, or the hub is moving it.
  assert.equal(awaitsPersonOn(at("調整役"), ready), false);
  assert.equal(awaitsPersonOn(at("hub"), ready), false);
  // The plan waits for approval, or the thread has nothing to deliver.
  assert.equal(awaitsPersonOn(at("人"), ready), true);
  assert.equal(awaitsPersonOn(at(null), ready), true);
  // Other states keep their own reading.
  assert.equal(awaitsPersonOn(at("調整役"), { state: "failed", action: null }), true);
  assert.equal(awaitsPersonOn(at("調整役"), { state: "working", action: null }), false);
});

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
  irreversible: true,
  proceeding: false,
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

test("a card's note names whoever asked the question", () => {
  const owners = [
    ["調整役", { thread: "coord", role: "coordinator" }],
    ["スレッド", { thread: "t-0123abcd", role: "thread" }],
  ] as const;
  for (const [asker, owner] of owners) {
    const idle = { ...owner, state: "idle" } as const;
    assert.equal(
      cardNote({ ...question, proceeding: true }, idle),
      `${asker}は推奨案で進めています。別の案を選ぶと、回答に合わせてやり直します。`,
    );
    assert.equal(cardNote({ ...question, proceeding: false }, idle), null);
    assert.equal(cardNote({ ...question, withdrawn: 7 }, idle), `${asker}が質問を取り下げました`);
    assert.equal(
      cardNote(question, { ...owner, state: "failed" }),
      `${asker}が終了したため回答できません`,
    );
    assert.equal(
      cardNote({ ...question, answered: answer }, idle),
      `回答済み　${answer.option}. ${answer.label}`,
    );
  }
});

test("an answer in the person's own words reads 自由記述, alone or beside the option", () => {
  const idle = { thread: "t-0123abcd", role: "thread", state: "idle" } as const;
  const words = { ...answer, option: null, label: null, text: "別の形で" };
  assert.equal(answerLabel(words), "自由記述");
  assert.equal(cardNote({ ...question, answered: words }, idle), "回答済み　自由記述");
  assert.equal(
    answerLabel({ ...answer, text: "補足" }),
    `${answer.option}. ${answer.label}＋自由記述`,
  );
  // Only a thread's or the coordinator's question takes words; the hub's gates do not.
  assert.equal(takesText({ origin: "agent" }), true);
  assert.equal(takesText({ origin: "hub" }), false);
  assert.deepEqual(
    cardOptions({ ...question, answered: words }).map((o) => o.chosen),
    question.options.map(() => false),
  );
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
    text: `検査待ち　${"x".repeat(48)}…`,
  });
  assert.deepEqual(summary({}), { tone: "pending", text: "検査中　pnpm test（abc1234）" });
  assert.deepEqual(summary({ state: "passed" }), {
    tone: "ok",
    text: "検査 通過　pnpm test（abc1234）",
  });
  assert.deepEqual(summary({ state: "skipped", reason: "外を読んだ" }), {
    tone: "pending",
    text: "検査 未実行　外を読んだ",
  });
  assert.deepEqual(
    summary({ state: "failed", exitCode: 1, reason: "check failed", tail: "failure output" }),
    {
      tone: "failed",
      text: "検査 失敗　pnpm test（abc1234）　exit 1　check failed",
      tail: "failure output",
    },
  );
});

const blocked = {
  thread: "worker",
  role: "thread",
  state: "blocked",
  casmId: "worker",
  reason: null,
  after: [],
  cards: [],
  undelivered: [],
} as unknown as ThreadView;
const queued = { seq: 9, at: answer.at, kind: "card.answered", origin: "human", v: 1 } as const;
const inbox = { hub: { running: true }, threads: [] } as unknown as InboxResponse;

function shown(view: Partial<ThreadView>, display?: Partial<ThreadDisplay>) {
  const known = display && {
    threads: { worker: { block: null, display, undelivered: { total: 0 }, deliveredAt: {} } },
  };
  const owner = { ...blocked, ...view } as ThreadView;
  return diagnosticFor("demo", inbox, owner, known as unknown as DiagnosticsResponse).display;
}

test("only an open card reads as a question, with or without the server's display state", () => {
  const cases: [Partial<ThreadView>, string, string, boolean][] = [
    [{ cards: [question] }, "awaiting_answer", "回答待ち", true],
    [
      { cards: [{ ...question, answered: answer }], undelivered: [queued] },
      "resume_pending",
      "再開待ち",
      false,
    ],
    [{ state: "review_ready", undelivered: [queued] }, "resume_pending", "再開待ち", false],
    [
      { readNotice: { state: "read_wait", summary: "調整役の許可待ち" } },
      "read_wait",
      "許可待ち",
      false,
    ],
    [
      { readNotice: { state: "read_setup", summary: "未設定" } },
      "read_setup",
      "資料の確認が必要",
      true,
    ],
    [{}, "unknown_wait", "待ち先不明", false],
    [{ waitFor: "human" }, "no_question", "連絡待ち", true],
    [{ state: "review_ready" }, "review_ready", "確認待ち", true],
    [{ state: "failed", cards: [question] }, "failed", "失敗", true],
    [{ state: "working", undelivered: [queued] }, "working", "作業中", false],
  ];
  for (const [view, state, label, attention] of cases) {
    const display = shown(view);
    assert.equal(display.state, state);
    assert.equal(display.label, label);
    assert.equal(displayLabel(state), label);
    assert.equal(awaitsPerson(display), attention);
    assert.equal(display.action === "answer_card", state === "awaiting_answer");
  }
  assert.ok(displayRank("awaiting_answer") < displayRank("no_question"));
  assert.ok(displayRank("no_question") < displayRank("resume_pending"));
  assert.equal(displayRank("future"), displayRank("done") + 1);
  // Reaching the autonomy limit leaves input queued until the person writes.
  assert.equal(awaitsPerson({ state: "resume_pending", action: "send_to_resume" }), true);
});

test("the server's display state wins unless the view contradicts its card", () => {
  const rejected = { state: "no_question", rejection: "options が必要です" } as const;
  assert.equal(shown({ waitFor: "human" }, rejected).rejection, rejected.rejection);
  const stale = { state: "awaiting_answer", action: "answer_card", cardId: "c-4" } as const;
  assert.equal(shown({ cards: [question] }, stale).cardId, "c-4");
  const answered = [{ ...question, answered: answer }];
  assert.equal(shown({ cards: answered, undelivered: [queued] }, stale).state, "resume_pending");
  assert.equal(shown({ state: "failed", cards: [question] }, stale).state, "failed");
  assert.equal(shown({ cards: [question] }, rejected).state, "awaiting_answer");
});

test("a newly pending message replaces stale review guidance until diagnostics refresh", () => {
  const message = {
    ...queued,
    kind: "message",
    origin: "agent",
    from: "coord",
    text: "確認依頼",
  } as const;
  const display = shown(
    { state: "review_ready", undelivered: [message] },
    { state: "review_ready" },
  );
  assert.equal(display.state, "resume_pending");
  assert.match(display.summary!, /調整役.*確認依頼.*次の巡回/);
});

test("automatic delivery is never announced while input or a question is outstanding", () => {
  const ready = {
    ...blocked,
    state: "review_ready",
    branch: "casm/worker",
    handle: "worker",
    delivery: { stage: "review", label: "", next: "", owner: "人", reason: null },
  } as ThreadView;
  assert.equal(canQueueAutomaticDelivery(ready), true);
  assert.equal(canQueueAutomaticDelivery({ ...ready, undelivered: [queued] }), false);
  assert.equal(canQueueAutomaticDelivery({ ...ready, cards: [question] }), false);
});

test("a delivery the hub takes in alone reads as its grey wait until the hub runs it", () => {
  const delivery = {
    stage: "review",
    owner: "人",
    label: "自動で入ります（取り込みの順番待ち）",
    next: "",
    reason: null,
    auto: "取り込みの順番待ち",
  } as const;
  // Held by the hub in its queue: still the wait, not the processing mark.
  const queuedAuto = { delivery: { ...delivery, automation: { state: "waiting" as const } } };
  assert.equal(autoWaitOf(queuedAuto), "自動取り込み待ち（取り込みの順番待ち）");
  assert.equal(autoWaitOf({ delivery }), "自動取り込み待ち（取り込みの順番待ち）");
  // The hub's own run, a recheck, the person's own action, or no auto mark keep their marks.
  assert.equal(
    autoWaitOf({ delivery: { ...delivery, automation: { state: "running" as const } } }),
    undefined,
  );
  assert.equal(autoWaitOf({ delivery: { ...delivery, recheck: "調整役の確認待ち" } }), undefined);
  assert.equal(autoWaitOf({ delivery }, "close:discarded"), undefined);
  const { auto: _, ...plain } = delivery;
  assert.equal(autoWaitOf({ delivery: plain }), undefined);
  assert.equal(autoWaitOf({}), undefined);
});

test("Web UI plan labels leave CLI text, refs, commands and the proposed PR intact", () => {
  const plan: DeliveryPlan = {
    id: "plan-1",
    repo: "/work/demo",
    remote: "origin",
    remoteId: "demo",
    branch: "casm/作業枝",
    head: "a".repeat(40),
    defaultBranch: "main",
    target: "main",
    method: "merge commit",
    worktree: "/work/作業枝",
    localBranch: "casm/作業枝",
    remoteBranch: "casm/作業枝",
    previousRemoteHead: null,
    cloudSource: null,
    intermediate: false,
    hostVerify: ["test", "作業枝"],
    hostScreenshot: true,
    message: { subject: "作業枝", body: "棚", description: "既定の枝" },
  };
  const cli = describePlan(plan);
  const web = describeWebPlan(plan);
  assert.match(web, /削除するリモートブランチ  casm\/作業枝/);
  assert.match(web, /削除するローカルブランチ  casm\/作業枝/);
  assert.ok(web.includes('["test","作業枝"]（撮影した PNG を保存し、ファイル一覧に表示）'));
  assert.match(web, /承認後に作業ブランチ/);
  assert.match(web, /PR 概要  既定の枝/);
  assert.match(cli, /削除するリモートブランチ  casm\/作業枝/);
  assert.equal(describePlan(plan), cli);
  const intermediate = describeWebPlan({ ...plan, intermediate: true, target: "staging" });
  assert.match(intermediate, /中間統合先  staging/);
  assert.doesNotMatch(intermediate, /削除する/);
});
