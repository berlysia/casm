import assert from "node:assert/strict";
import { test } from "node:test";
import { KNOWN, UNLISTED, type Card, type ThreadView } from "../src/project/derive.ts";
import type { Event } from "../src/project/store.ts";
import {
  coordinatorTimeline,
  eventSummary,
  runCounts,
  statusRuns,
  threadTimeline,
} from "../src/project/web/client/model/timeline.ts";

const at = "2026-12-07T08:00:00Z";

function event(seq: number, kind: string, fields: Partial<Event> = {}): Event {
  return { v: 1, seq, at, kind, origin: "hub", ...fields };
}

function view(fields: Partial<ThreadView> = {}): ThreadView {
  return {
    thread: "worker",
    role: "thread",
    title: "調査",
    agent: "codex",
    model: null,
    effort: null,
    casmId: null,
    branch: null,
    targetRef: null,
    handle: null,
    createdAt: at,
    createdSeq: 1,
    requestSeq: null,
    state: "idle",
    reason: null,
    lastPost: null,
    progress: null,
    cards: [],
    undelivered: [],
    rejected: 0,
    tainted: false,
    turns: 0,
    lastHumanSeq: 0,
    autonomousWakes: 0,
    after: [],
    ...fields,
  };
}

function card(seq: number, fields: Partial<Card> = {}): Card {
  return {
    card: `c-${seq}`,
    seq,
    thread: "worker",
    question: "どちらにしますか？",
    options: [],
    recommended: null,
    cardSha256: "hash",
    origin: "agent",
    about: null,
    irreversible: true,
    proceeding: false,
    tainted: false,
    answered: null,
    withdrawn: null,
    ...fields,
  };
}

test("the coordinator interleaves ledger events, thread births, cards and answers by sequence", () => {
  const answered = card(5, {
    question: "問".repeat(81),
    answered: { at, seq: 8, option: 2, label: "続ける" },
  });
  const withdrawn = card(6, { withdrawn: 15 });
  const waiting = card(10);
  const coordCard = card(2, { thread: "coord" });
  const progress = [{ text: "確認", status: "doing" }];
  const coord = view({
    thread: "coord",
    role: "coordinator",
    state: "working",
    cards: [coordCard],
    progress,
  });
  const worker = view({ cards: [waiting, withdrawn, answered], state: "blocked" });
  const finished = view({
    thread: "finished",
    createdSeq: null,
    state: "done",
    cards: [card(11, { thread: "finished" })],
  });
  const events = [
    event(9, "report", { about: "worker", state: "review_ready" }),
    event(7, "report", { about: "worker", state: "blocked", card: withdrawn.card }),
    event(5, "ask"),
    event(4, "report", { about: "worker", state: "blocked" }),
    event(3, "reply", { text: "見ています" }),
  ];
  const inbox = { threads: [worker, finished] };
  const result = coordinatorTimeline(inbox, { view: coord, events });
  assert.deepEqual(
    result.items.map(({ seq, kind }) => [seq, kind]),
    [
      [1, "divider"],
      [2, "card"],
      [3, "message"],
      [4, "divider"],
      [5, "card"],
      [6, "card"],
      [8, "answer"],
      [9, "divider"],
      [10, "card"],
      [11, "card"],
    ],
  );
  assert.equal(result.working, true);
  assert.equal(result.progress, progress);
  assert.deepEqual(result.waitingCards, [coordCard, waiting]);
  assert.deepEqual(
    result.items.find((item) => item.seq === 8),
    {
      kind: "answer",
      owner: worker,
      seq: 8,
      at,
      question: `${"問".repeat(80)}…`,
      text: "2. 続ける",
    },
  );
  assert.deepEqual(
    result.items.find((item) => item.seq === 1),
    {
      kind: "divider",
      seq: 1,
      at,
      text: "スレッド作成　調査（codex）",
      tone: null,
      action: { kind: "thread", thread: "worker", label: "調査" },
    },
  );
  assert.deepEqual(
    result.items.find((item) => item.seq === 9),
    {
      kind: "divider",
      seq: 9,
      at,
      text: "調査 が「確認待ち」になりました",
      tone: "review_ready",
      action: { kind: "thread", thread: "worker", label: "調査" },
    },
  );
  assert.deepEqual(
    result.items.find((item) => item.seq === 6),
    {
      kind: "card",
      seq: 6,
      at: null,
      card: withdrawn,
      owner: worker,
    },
  );
  assert.deepEqual(
    coordinatorTimeline(inbox, { view: coord, events }, true)
      .items.filter((item) => item.kind === "log")
      .map((item) => item.seq),
    [7],
  );
  assert.deepEqual(
    events.map((e) => e.seq),
    [9, 7, 5, 4, 3],
  );
});

test("the coordinator uses the inbox copy of its own cards when present", () => {
  const coord = view({
    thread: "coord",
    role: "coordinator",
    cards: [card(4, { thread: "coord" })],
  });
  const inboxCoord = { ...coord, cards: [card(5, { thread: "coord" })] };
  const result = coordinatorTimeline(
    { threads: [inboxCoord] },
    { view: coord, events: [event(4, "ask")] },
  );
  assert.deepEqual(
    result.items.map((item) => item.seq),
    [5],
  );
  assert.deepEqual(result.waitingCards, inboxCoord.cards);
});

test("both conversations identify human, vouched proxy and relayed messages", () => {
  const human = event(1, "message", { origin: "human", text: "人の発言" });
  const proxy = event(2, "message", {
    origin: "agent",
    vouched: true,
    from: "codex:123",
    text: "代理",
  });
  const relay = event(3, "message", {
    origin: "agent",
    from: "worker",
    tainted: true,
    text: "伝言",
  });
  const fallback = event(4, "message", { origin: "agent", vouched: true, text: "代理" });
  const data = { events: [human, proxy, relay, fallback], view: view({ undelivered: [proxy] }) };
  for (const result of [threadTimeline(data), coordinatorTimeline({ threads: [] }, data)]) {
    assert.equal(result.undeliveredCount, 1);
    assert.deepEqual(
      result.items.map((item) => {
        assert.equal(item.kind, "message");
        return [item.side, item.who, item.tone, item.undelivered, item.tainted, item.text];
      }),
      [
        ["right", "あなた", null, false, false, "人の発言"],
        ["right", "外部エージェント（Codex）", "proxy", true, false, "代理"],
        ["left", "worker からの伝言", "relay", false, true, "伝言"],
        ["right", "外部エージェント", "proxy", false, false, "代理"],
      ],
    );
  }
});

test("reference notices explain deferred delivery and unread closure outside the pending count", () => {
  const notice = event(2, "message", {
    origin: "agent",
    from: "coord",
    notice: true,
    text: "参考",
    deliveryState: "queued",
    canWithdraw: true,
  });
  for (const state of ["review_ready", "done"] as const) {
    const conversation = threadTimeline({ view: view({ state }), events: [notice] });
    const item = conversation.items[0];
    assert.ok(item?.kind === "message");
    assert.match(item.who, state === "done" ? /未読のまま終了/ : /次の再開時に配達/);
    assert.equal(item.undelivered, false);
    assert.equal(conversation.undeliveredCount, 0);
  }
});

test("an answer in the person's own words shows the words, alone or after the option", () => {
  const words = card(3, { answered: { option: null, label: null, text: "別の形で", seq: 9, at } });
  const supplement = card(4, {
    answered: { option: 1, label: "続ける", text: "補足", seq: 11, at },
  });
  const events = [
    event(3, "ask"),
    event(4, "ask"),
    event(9, "card.answered", { card: "c-3", text: "別の形で" }),
    event(11, "card.answered", { card: "c-4", option: 1, label: "続ける", text: "補足" }),
  ];
  const result = threadTimeline({ events, view: view({ cards: [words, supplement] }) });
  const answers = result.items.filter((item) => item.kind === "answer");
  assert.deepEqual(
    answers.map((item) => item.kind === "answer" && item.text),
    ["別の形で", "1. 続ける\n補足"],
  );
});

test("the thread keeps event order and shows a pending answer after its bubble", () => {
  const answer = event(9, "card.answered", { card: "c-3", option: 1, label: "続ける" });
  const answered = card(3, { answered: { option: 1, label: "続ける", seq: 9, at } });
  const events = [
    event(2, "thread.created", { agent: "codex", briefHead: "依頼の冒頭" }),
    event(3, "ask"),
    event(4, "ask"),
    answer,
    event(7, "report", { state: "review_ready" }),
    event(10, "thread.closed", { verdict: "adopted" }),
  ];
  const data = { events, view: view({ cards: [answered], undelivered: [answer] }) };
  const result = threadTimeline(data);
  assert.deepEqual(
    result.items.map(({ seq, kind }) => [seq, kind]),
    [
      [2, "divider"],
      [2, "brief"],
      [3, "card"],
      [9, "answer"],
      [9, "divider"],
      [7, "divider"],
      [10, "divider"],
    ],
  );
  assert.equal(result.working, false);
  assert.equal(result.undeliveredCount, 1);
  assert.deepEqual(result.items[1], { kind: "brief", at, seq: 2, text: "依頼の冒頭" });
  assert.deepEqual(result.items[4], {
    kind: "divider",
    seq: 9,
    at,
    text: "c-3 への回答は未配達",
    tone: "pending",
    action: null,
  });
  assert.deepEqual(result.items[5], {
    kind: "divider",
    seq: 7,
    at,
    text: "状態が「確認待ち」になりました",
    tone: "review_ready",
    action: { kind: "diff" },
  });
  assert.deepEqual(result.items[6], {
    kind: "divider",
    seq: 10,
    at,
    text: "スレッドを閉じました（結果　採用（adopted））",
    tone: "done",
    action: null,
  });

  const delivered = { ...data, view: { ...data.view, undelivered: [] } };
  assert.deepEqual(
    threadTimeline(delivered)
      .items.filter((item) => item.seq === 9)
      .map((item) => item.kind),
    ["answer"],
  );
  assert.deepEqual(
    threadTimeline(delivered, true)
      .items.filter((item) => item.kind === "log")
      .map((item) => [item.seq, item.eventKind]),
    [
      [4, "ask"],
      [9, "card.answered"],
    ],
  );
});

test("the coordinator shows verification outcomes with a link target and shows starts only in detail", () => {
  const events = [
    event(2, "verify.started", { about: "worker" }),
    event(3, "verify.finished", { about: "worker", ok: true }),
    event(4, "verify.finished", { about: "worker", ok: false, exitCode: 1 }),
    event(5, "verify.skipped", { about: "other" }),
    event(6, "verify.finished", {
      about: "worker",
      ok: false,
      exitCode: 0,
      reason: "検査中に作業枝が進みました（開始 f922255 → 終了 71a59a9）",
    }),
  ];
  const coord = view({ thread: "coord", role: "coordinator" });
  const inbox = { threads: [view({ createdSeq: null })] };
  const data = { view: coord, events };
  assert.deepEqual(coordinatorTimeline(inbox, data).items, [
    {
      kind: "divider",
      seq: 3,
      at,
      text: "調査 の検査 通過",
      tone: "ok",
      action: { kind: "thread", thread: "worker", label: "調査" },
    },
    {
      kind: "divider",
      seq: 4,
      at,
      text: "調査 の検査 失敗（exit 1）",
      tone: "failed",
      action: { kind: "thread", thread: "worker", label: "調査" },
    },
    {
      kind: "divider",
      seq: 5,
      at,
      text: "other の検査は未実行",
      tone: "failed",
      action: { kind: "thread", thread: "other", label: "other" },
    },
    {
      kind: "divider",
      seq: 6,
      at,
      text: "調査 の検査 失敗（exit 0）: 検査中に作業ブランチが更新されました（開始 f922255 → 終了 71a59a9）",
      tone: "failed",
      // A reason has no set length, so the linked line wraps instead of squeezing the title.
      action: { kind: "thread", thread: "worker", label: "調査", wrap: true },
    },
  ]);
  assert.equal(coordinatorTimeline(inbox, data, true).items[0]?.kind, "log");
});

test("the coordinator sees a retried check after the failure it repeats, with the reason", () => {
  const commit = "418c2660".padEnd(40, "0");
  const events = [
    event(2, "verify.started", { about: "worker", commit }),
    event(3, "verify.finished", {
      about: "worker",
      started: 2,
      ok: false,
      exitCode: null,
      reason: "timed out after 900s",
    }),
    event(4, "verify.retry", {
      origin: "agent",
      thread: "coord",
      about: "worker",
      commit,
      failed: 3,
      reason: "時間切れで、落ちたテストは変更と無関係",
    }),
    event(5, "verify.started", { about: "worker", commit, retry: 4 }),
    event(6, "verify.finished", { about: "worker", started: 5, retry: 4, ok: true, exitCode: 0 }),
    event(7, "verify.finished", { about: "worker", started: 5, retry: 4, ok: false, exitCode: 1 }),
  ];
  const coord = view({ thread: "coord", role: "coordinator" });
  const inbox = { threads: [view({ createdSeq: null })] };
  const action = { kind: "thread", thread: "worker", label: "調査" };
  assert.deepEqual(coordinatorTimeline(inbox, { view: coord, events }).items, [
    {
      kind: "divider",
      seq: 3,
      at,
      text: "調査 の検査 失敗: timed out after 900s",
      tone: "failed",
      action: { ...action, wrap: true },
    },
    {
      kind: "divider",
      seq: 4,
      at,
      text: "調査 の検査を、調整役が同じコミット（418c2660）でやり直します（前回は失敗）: 時間切れで、落ちたテストは変更と無関係",
      tone: "pending",
      // A plain divider wraps; the linked one-line row would hide the name behind the reason.
      action: null,
    },
    { kind: "divider", seq: 6, at, text: "調査 の検査（やり直し） 通過", tone: "ok", action },
    {
      kind: "divider",
      seq: 7,
      at,
      text: "調査 の検査（やり直し） 失敗（exit 1）",
      tone: "failed",
      action,
    },
  ]);
});

test("coordinator-pane posts carry the threads they name by id or whole title", () => {
  const research = view({ thread: "t-0a1b2c3d", title: "棚と記憶の見せ方を決める" });
  const shortTitle = view({ thread: "t-11112222", title: "調査" });
  const coord = view({ thread: "coord", role: "coordinator", title: "棚と記憶の見せ方を決める" });
  const inbox = { threads: [research, shortTitle, coord] };
  const events = [
    event(10, "reply", {
      text: "t-11112222 を見ました。「棚と記憶の見せ方を決める」は t-0a1b2c3d で進めます",
    }),
    event(11, "message", { origin: "human", text: "t-0a1b2c3d の件どう？" }),
    event(12, "reply", { text: "調査を続けます。t-0a1b2c3dx や xt-11112222 は別物" }),
  ];
  const mentions = coordinatorTimeline(inbox, {
    view: view({ thread: "coord", role: "coordinator" }),
    events,
  })
    .items.filter((item) => item.kind === "message")
    .map((item) => item.mentions ?? null);
  assert.deepEqual(mentions, [
    [
      { thread: "t-11112222", title: "調査" },
      { thread: "t-0a1b2c3d", title: "棚と記憶の見せ方を決める" },
    ],
    [{ thread: "t-0a1b2c3d", title: "棚と記憶の見せ方を決める" }],
    null,
  ]);
});

test("the detail log summarizes delivery, reports and progress; unknown events remain visible", () => {
  assert.equal(eventSummary(event(8, "delivered", { seqs: [2, 4] })), "#8  hub  配達　#2, #4");
  assert.equal(
    eventSummary(event(9, "report", { about: "worker", state: "paused" })),
    "#9  hub  worker  一時停止",
  );
  assert.equal(
    eventSummary(
      event(10, "progress", {
        items: [
          { status: "done", text: "a" },
          { status: "doing", text: "b" },
          { status: "todo", text: "c" },
        ],
      }),
    ),
    "#10  hub  ✓ a / ▶ b / ○ c",
  );
  assert.deepEqual(
    threadTimeline({ view: view(), events: [event(11, "new.event", { text: "detail" })] }).items,
    [
      {
        kind: "divider",
        seq: 11,
        at,
        tone: null,
        action: null,
        text: "この画面が対応していない記録　detail",
      },
    ],
  );
});

test("worktree check changes stay in the detail log while the header shows the result", () => {
  const events = [
    event(5, "thread.unchanged", { dirty: true }),
    event(6, "thread.unchanged", { dirty: false }),
  ];
  const data = { view: view(), events };
  assert.deepEqual(threadTimeline(data).items, []);
  const items = threadTimeline(data, true).items;
  assert.deepEqual(items.map((item) => item.kind), ["log", "log"]);
  assert.match(eventSummary(events[0]!), /確認できませんでした/);
  assert.match(eventSummary(events[1]!), /変更はありません/);
});

test("only a completed discard reports deletion, not approval or a manual close", () => {
  const line = (kind: string, fields: Partial<Event> = {}) => {
    const data = { view: view(), events: [event(5, kind, { thread: "worker", ...fields })] };
    const item = threadTimeline(data).items[0];
    assert.ok(item?.kind === "divider");
    return item.text;
  };
  assert.match(line("discard.proposed", { reason: "比較済み" }), /閉じる案.*比較済み/);
  assert.match(line("discard.approved"), /承認.*削除前/);
  assert.match(line("discard.rejected"), /却下.*納品前確認は残ります/);
  assert.match(line("discard.stopped", { reason: "作業場所を確認してください" }), /作業場所/);
  assert.doesNotMatch(line("thread.closed", { verdict: "discarded" }), /削除/);
  assert.match(line("thread.closed", { verdict: "discarded", cleaned: true }), /削除.*棚/);
});

test("no conversation shows a ledger event by its internal name", () => {
  const coord = view({ thread: "coord", role: "coordinator" });
  // The ledger records these for one side only: a worker's lifecycle, and the coordinator's
  // own lifecycle, requests and checks of branches.
  const workerOnly = /^(thread\.(reviewed|failed|closed|paused)|verify\.prioritize)$/;
  const coordinatorOnly =
    /^(coordinator\.|verify\.(?!prioritize$)|ci\.status$|thread\.(requested|refused)$|review\.images\.skipped$)/;
  for (const kind of new Set([...KNOWN, "verify.changed"]))
    for (const result of [
      !coordinatorOnly.test(kind) &&
        threadTimeline({ view: view(), events: [event(5, kind, { thread: "worker" })] }),
      !workerOnly.test(kind) &&
        coordinatorTimeline(
          { threads: [] },
          { view: coord, events: [event(5, kind, { thread: "coord" })] },
        ),
    ])
      for (const item of result ? result.items : []) {
        if (item.kind !== "divider") continue;
        assert.ok(!item.text.includes(kind), item.text);
        assert.doesNotMatch(item.text, /#5|hub|対応していない/, kind);
      }
});

for (const kind of UNLISTED)
  test(`the hub's own ${kind} note never shows, even in the detail log`, () => {
    const note = event(5, kind, { operation: { kind: "memory.delete", topic: "old" }, text: "x" });
    const coord = view({ thread: "coord", role: "coordinator" });
    for (const detail of [false, true]) {
      assert.deepEqual(threadTimeline({ view: view(), events: [note] }, detail).items, []);
      assert.deepEqual(
        coordinatorTimeline({ threads: [] }, { view: coord, events: [note] }, detail).items,
        [],
      );
    }
  });

test("a deferred memory deletion shows its request and result, not the hub's note", () => {
  const coord = view({ thread: "coord", role: "coordinator" });
  const events = [
    event(5, "memory.deferred", { operation: { kind: "memory.delete", topic: "old" } }),
    event(6, "memory.delete.requested", { topic: "old" }),
    event(7, "memory.deleted", { topic: "old" }),
    event(8, "memory.rejected", { topic: "old" }),
  ];
  assert.deepEqual(
    coordinatorTimeline({ threads: [] }, { view: coord, events }).items.map((item) =>
      item.kind === "divider" ? item.text : item.kind,
    ),
    ["記憶の削除依頼　old", "記憶の削除: old", "記憶の却下: old"],
  );
});

test("events that had no wording now say what happened", () => {
  const text = (kind: string, fields: Partial<Event> = {}) => {
    const [item] = threadTimeline({
      view: view(),
      events: [event(5, kind, { thread: "worker", ...fields })],
    }).items;
    assert.ok(item?.kind === "divider");
    return item.text;
  };
  assert.match(text("delivery.hold", { hold: true, reason: "画像を確認" }), /画像を確認/);
  assert.match(text("delivery.hold", { hold: false }), /解除/);
  assert.match(
    text("delivery.hold.refused", { reason: "すでに指定されています" }),
    /申請を受け付けませんでした.*すでに指定/,
  );
  assert.equal(text("thread.started"), "作業を開始しました");
  assert.equal(
    text("thread.base", { targetRef: "refs/heads/main" }),
    "作業の起点を決めました: main",
  );
  assert.equal(
    text("delivery.progress", { stage: "checks", reason: "検査中です" }),
    "納品の状況　チェック待ち: 検査中です",
  );
  assert.equal(text("delivery.progress", { stage: "later" }), "納品の状況　状況を更新");
  assert.equal(text("delivery.approved", { auto: true }), "納品を自動で承認しました");
  assert.equal(
    text("delivery.deferred", { reason: "未配達の入力があるため、届いてから衝突を展開します" }),
    "デフォルトブランチとの衝突の展開を見送っています: 未配達の入力があるため、届いてから衝突を展開します",
  );
  assert.ok(KNOWN.has("delivery.deferred"));
});

test("a thread's birth appears once in the coordinator pane, as its own row", () => {
  const coord = view({ thread: "coord", role: "coordinator" });
  const created = event(5, "thread.created", { thread: "t-0123abcd", title: "比較" });
  const rows = (threads: ThreadView[]) =>
    coordinatorTimeline({ threads }, { view: coord, events: [created] }).items.map((item) =>
      item.kind === "divider" ? item.text : item.kind,
    );
  assert.deepEqual(rows([view({ thread: "t-0123abcd", title: "比較", createdSeq: 5 })]), [
    "スレッド作成　比較（codex）",
  ]);
  assert.deepEqual(rows([]), ["スレッドを作成しました　比較"]);
});

test("a thread waiting for delivery approval shows in the coordinator pane after its report", () => {
  const review = {
    stage: "review",
    review: { head: "a".repeat(40), at: "2026-12-08T10:42:00+09:00", checks: "報告とテストを確認" },
    label: "未納品（承認待ち）",
    next: "納品案を確認する",
    owner: "人",
    reason: null,
  };
  const inbox = {
    threads: [
      view({ thread: "coord", role: "coordinator", title: "調整役", createdSeq: null }),
      view({ thread: "ready", branch: "casm/ready", state: "review_ready", delivery: review }),
      view({ thread: "later", branch: "casm/later", state: "review_ready", delivery: review }),
      // Not the person's turn: the hub is delivering, or the thread is still working.
      view({
        thread: "pushing",
        branch: "casm/pushing",
        state: "review_ready",
        delivery: { ...review, stage: "pushed", owner: "hub" },
      }),
      view({ thread: "busy", branch: "casm/busy", state: "working", delivery: review }),
      view({ thread: "nobranch", state: "review_ready", delivery: review }),
    ],
  };
  const coord = view({ thread: "coord", role: "coordinator", createdSeq: null });
  const events = [
    event(5, "report", { about: "ready", state: "review_ready" }),
    event(6, "reply", { text: "了解です" }),
  ];
  const result = coordinatorTimeline(inbox, { view: coord, events });
  const deliveries = result.items.filter((item) => item.kind === "delivery");
  assert.deepEqual(
    deliveries.map((item) => item.kind === "delivery" && item.owner.thread),
    ["ready", "later", "pushing"],
  );
  const order = result.items.map((item) =>
    item.kind === "delivery" ? `delivery:${item.owner.thread}` : item.seq,
  );
  assert.ok(order.indexOf("delivery:ready") === order.indexOf(5) + 1);
  assert.deepEqual(order.slice(-2), ["delivery:later", "delivery:pushing"]);
  assert.deepEqual(result.waitingDeliveries, ["ready", "later"]);
});

test("dispatch notice identifies the recipient and the next actor", () => {
  const coord = view({ thread: "coord", role: "coordinator" });
  const target = view({ thread: "t-0123abcd", title: "資料の受け渡し" });
  const denied = event(2, "protocol.rejected", {
    feedback: true,
    action: "thread.send",
    target: target.thread,
    reason: "起動またはスレッド自体が失敗したため再開できません",
  });
  const summary = (workers: ThreadView[], state: ThreadView["state"]) => {
    const current = { ...coord, state, undelivered: [denied] };
    const item = coordinatorTimeline(
      { threads: [current, ...workers] },
      { view: current, events: [denied] },
    ).items.find((i) => i.seq === 2);
    assert.ok(item?.kind === "divider");
    return item.text;
  };
  assert.match(summary([target], "idle"), /資料の受け渡し.*再開できません.*調整役が.*出し直/);
  assert.match(summary([], "idle"), /t-0123abcd/);
  assert.match(summary([], "paused"), /調整役.*再開してください/);
});

test("dispatch wait follows the diagnosed request, even for identical titles", () => {
  const coord = view({ thread: "coord", role: "coordinator" });
  const events = [1, 2].map((seq) =>
    event(seq, "thread.requested", { title: "比較", agent: "codex" }),
  );
  const pending = {
    seq: 2,
    title: "比較",
    agent: "codex",
    cardId: null,
    reason: "concurrency_full" as const,
  };
  const timeline = (threads: ThreadView[]) =>
    coordinatorTimeline({ threads }, { view: coord, events }, false, {
      pendingRequests: [pending],
      block: null,
    }).items;
  const rows = timeline([coord]);
  assert.doesNotMatch(JSON.stringify(rows[0]), /自動/);
  assert.match(JSON.stringify(rows[1]), /枠が空.*自動/);
  assert.doesNotMatch(JSON.stringify(timeline([coord, view({ requestSeq: 2 })])), /枠が空/);
});

test("an undelivered rejection uses the coordinator's diagnosed recovery action", () => {
  const denied = event(2, "protocol.rejected", {
    feedback: true,
    action: "thread.new",
    reason: "bad title",
  });
  const coord = view({ thread: "coord", role: "coordinator", undelivered: [denied] });
  const diagnostic = {
    pendingRequests: [],
    block: {
      kind: "hub_stopped",
      action: "start_hub",
      command: "casm hub run",
      needsHuman: true,
      summary: "Hub が停止しています",
      resolution: "Hub を起動してください。",
    },
  } as const;
  const row = coordinatorTimeline({ threads: [coord] }, { view: coord, events: [denied] }, false, {
    block: diagnostic.block,
    pendingRequests: [],
  }).items[0];
  assert.ok(row?.kind === "divider");
  assert.match(row.text, /Hub を起動してください/);
  assert.doesNotMatch(row.text, /出し直します/);
});

test("only the requester sees the preview and its image, without a second shelf notice", () => {
  const file = {
    id: "human/att/" + "a".repeat(64) + "/preview-2.png",
    name: "preview-2.png",
    sha256: "a".repeat(64),
    bytes: 100,
    mime: "image/png",
  };
  const events = [
    event(1, "preview.requested", { thread: "worker", origin: "agent" }),
    event(2, "preview.started", { thread: "worker", request: 1 }),
    event(3, "file.put", { thread: "worker", preview: 2, path: "worker/preview-2.png" }),
    event(4, "preview.finished", {
      thread: "worker",
      request: 1,
      ok: true,
      reason: "worker/preview-2.png",
      attachments: [file],
    }),
  ];
  const { items } = threadTimeline({ view: view(), events });
  assert.equal(items.length, 3);
  const [request, pending, result] = items;
  assert.ok(request?.kind === "divider" && request.text.includes("撮影を依頼"));
  assert.ok(pending?.kind === "divider" && pending.text.includes("撮影結果を待っています"));
  assert.equal(pending.tone, "pending");
  assert.ok(result?.kind === "message" && result.text.includes("撮影しました"));
  assert.deepEqual(result.attachments, [file]);
  assert.equal(result.replyable, false);
  const coord = view({ thread: "coord", role: "coordinator" });
  for (const detail of [false, true])
    assert.deepEqual(
      coordinatorTimeline({ threads: [] }, { view: coord, events }, detail).items,
      [],
    );
});

test("the requester sees a bounded explanation when a preview fails or is skipped", () => {
  const events = [
    event(1, "preview.finished", { ok: false, reason: "幅が超過しました\n" + "x".repeat(4000) }),
    event(2, "preview.finished", {
      ok: false,
      reason: "外部資料を参照した案件は途中撮影できません",
    }),
  ];
  const [failure, skipped] = threadTimeline({ view: view(), events }).items;
  assert.ok(failure?.kind === "divider" && failure.text.includes("幅が超過しました"));
  assert.equal(failure.tone, "failed");
  assert.ok(failure.text.length < 300);
  assert.ok(skipped?.kind === "divider" && skipped.text.includes("外部資料"));
});

test("a withdrawn card is named in its asker's conversation, the thread's or the coordinator's", () => {
  const withdrawn = event(12, "card.withdrawn", {
    origin: "agent",
    thread: "worker",
    card: "c-6",
    reason: "方針が変わった",
  });
  const own = threadTimeline({ view: view(), events: [withdrawn] });
  assert.deepEqual(
    own.items.map((item) => (item.kind === "divider" ? item.text : item.kind)),
    ["質問 c-6 を取り下げました: 方針が変わった"],
  );
  const coord = view({ thread: "coord", role: "coordinator" });
  const relayed = coordinatorTimeline({ threads: [view()] }, { view: coord, events: [withdrawn] });
  assert.match(
    relayed.items.map((item) => (item.kind === "divider" ? item.text : "")).join("\n"),
    /調査が質問 c-6 を取り下げました/,
  );
});

test("the coordinator's conversation names a red GitHub CI run and its return to green", () => {
  const coord = view({ thread: "coord", role: "coordinator" });
  const texts = coordinatorTimeline(
    { threads: [] },
    {
      view: coord,
      events: [
        event(5, "ci.status", { thread: "coord", status: "failed", branch: "main", workflow: "CI" }),
        event(6, "ci.status", { thread: "coord", status: "recovered", branch: "main", workflow: "CI" }),
        event(7, "ci.status", { thread: "coord", status: "unreadable", branch: "main", reason: "HTTP 403" }),
      ],
    },
  ).items.flatMap((item) => (item.kind === "divider" ? [item.text] : []));
  assert.deepEqual(texts, [
    "GitHub CI（main・CI）が失敗",
    "GitHub CI（main・CI）が緑に戻りました",
    "GitHub CI（main）の結果を読めません: HTTP 403",
  ]);
});

test("a handoff note folds to one line naming its writer and keeps the whole text", () => {
  const note = "続きに要る事柄。\n".repeat(120);
  const coord = view({ thread: "coord", role: "coordinator" });
  const coordinator = coordinatorTimeline(
    { threads: [] },
    {
      view: coord,
      events: [event(6521, "handoff", { origin: "agent", thread: "coord", text: note })],
    },
  );
  assert.deepEqual(coordinator.items, [
    {
      kind: "handoff",
      seq: 6521,
      at,
      summary: "調整役の引き継ぎの文",
      text: note,
    },
  ]);
  const thread = threadTimeline({
    view: view(),
    events: [event(40, "handoff", { origin: "agent", thread: "worker", text: note })],
  });
  assert.deepEqual(
    thread.items.map((item) => item.kind === "handoff" && [item.summary, item.text]),
    [["スレッド（codex）の引き継ぎの文", note]],
  );
});

const flakyTest = (name: string, count: number) => ({
  file: "test/a.test.ts",
  name,
  count,
  checks: [3],
});
test("a passing retry names the flaky tests of its first failure with their counts", () => {
  const events = [
    event(6, "verify.finished", {
      about: "worker",
      started: 5,
      retry: 4,
      ok: true,
      exitCode: 0,
      retriedTests: [{ file: "test/a.test.ts", name: "slow one" }],
      flakyTests: [flakyTest("slow one", 3)],
    }),
    event(7, "verify.finished", {
      about: "worker",
      retry: 4,
      ok: true,
      retriedTests: [],
      retriedTestsMore: true,
      flakyTests: [flakyTest("a", 1), flakyTest("b", 2), flakyTest("c", 1)],
    }),
    // A failure judges nothing; a retry whose first failure named no test says nothing either.
    event(8, "verify.finished", {
      about: "worker",
      ok: false,
      exitCode: 1,
      failedTests: [{ file: "test/a.test.ts", name: "slow one" }],
    }),
    event(10, "verify.finished", { about: "worker", retry: 4, ok: true, retriedTests: [] }),
  ];
  const coord = view({ thread: "coord", role: "coordinator" });
  const inbox = { threads: [view({ createdSeq: null })] };
  const rows = coordinatorTimeline(inbox, { view: coord, events }).items.map((item) => {
    const { text, action } = item as { text?: string; action?: unknown };
    return { text, linked: action != null };
  });
  // A row with tests wraps without the thread link (a linked row is fixed to one line); a row
  // without tests keeps the link.
  assert.deepEqual(rows, [
    {
      text: "調査 の検査（やり直し） 通過 — 揺れているテスト: test/a.test.ts › slow one（これまで 3 回）",
      linked: false,
    },
    {
      text: "調査 の検査（やり直し） 通過 — 揺れているテスト: test/a.test.ts › a（これまで 1 回）、test/a.test.ts › b（これまで 2 回） ほか 1 件（記録の上限を超えて落ちたテストあり）",
      linked: false,
    },
    { text: "調査 の検査 失敗（exit 1）", linked: true },
    { text: "調査 の検査（やり直し） 通過", linked: true },
  ]);
});

test("file notices show the linked destination even for a legacy relative path", () => {
  for (const path of ["report.md", "worker/report.md"]) {
    const { items } = threadTimeline({
      view: view(),
      events: [event(1, "file.put", { thread: "worker", path })],
    });
    const receipt = items[0];
    assert.ok(receipt?.kind === "divider");
    assert.equal(receipt.text, "ファイルを保存しました。保存先　worker/report.md");
    assert.deepEqual(receipt.action, { kind: "file", path: "worker/report.md" });
  }
});

test("neighbouring status lines share a block; replies, cards and notices that need a person do not", () => {
  const coord = view({ thread: "coord", role: "coordinator" });
  const worker = view({ createdSeq: 2, cards: [card(9)] });
  const events = [
    event(1, "thread.requested", { title: "調査", agent: "codex" }),
    event(3, "verify.finished", { about: "worker", ok: false, exitCode: 1 }),
    event(4, "verify.retry", { about: "worker", commit: "418c2660", reason: "時間切れ" }),
    event(5, "reply", { text: "検査をやり直しています" }),
    event(6, "verify.finished", { about: "worker", retry: 4, ok: true }),
    event(7, "report", { about: "worker", state: "review_ready" }),
    event(8, "report", { about: "worker", state: "done" }),
    event(10, "report", { about: "worker", state: "blocked" }),
    event(11, "protocol.rejected", { feedback: true, action: "thread.new", reason: "bad title" }),
    event(12, "coordinator.failed", { reason: "終了コード 1" }),
    event(13, "coordinator.paused"),
    event(14, "report", { about: "worker", state: "failed" }),
    event(15, "thread.requested", { title: "比較", agent: "codex" }),
    event(16, "report", { about: "worker", state: "paused" }),
  ];
  const { items } = coordinatorTimeline({ threads: [worker] }, { view: coord, events }, false, {
    pendingRequests: [
      { seq: 15, title: "比較", agent: "codex", cardId: null, reason: "concurrency_full" },
    ],
    block: null,
  });
  const blocks = statusRuns(items);
  assert.deepEqual(
    blocks.map((block) => block.map((item) => item.seq)),
    // 15 still waits to start, so it stays in view between two status lines.
    [[1, 2, 3, 4], [5], [6, 7, 8], [9], [10], [11], [12], [13], [14], [15], [16]],
  );
  assert.deepEqual(
    [blocks[0]!, blocks[2]!].map((run) => runCounts(run).map((c) => `${c.label} ${c.count}`)),
    [
      ["失敗 1", "待機 1", "作成 1", "作成依頼 1"],
      ["確認待ち 1", "完了 1", "通過 1"],
    ],
  );
  assert.deepEqual(statusRuns([]), []);
});

test("words outside a reply fold to one line at the end of their turn, in either conversation", () => {
  const events = [
    event(1, "message", { origin: "human", text: "進み具合は？" }),
    event(2, "turn.finished", { turn: 1 }),
    event(3, "turn.finished", { turn: 2 }),
  ];
  const asides = { 2: "確認して返事します。" };
  const coord = view({ thread: "coord", role: "coordinator" });
  const both = [
    ["調整役", coordinatorTimeline({ threads: [] }, { view: coord, events, asides })],
    ["スレッド（codex）", threadTimeline({ view: view(), events, asides })],
  ] as const;
  for (const [who, { items }] of both) {
    assert.deepEqual(items.slice(1), [
      { kind: "aside", seq: 2, at, summary: who + "の返信ではない発言", text: asides[2] },
    ]);
  }
  const report = event(4, "report", { about: "worker", state: "done" });
  const { items } = coordinatorTimeline(
    { threads: [] },
    { view: coord, events: [...events, report], asides },
  );
  const run = statusRuns(items)[1]!;
  assert.deepEqual(
    runCounts(run).map((c) => `${c.label} ${c.count}`),
    ["完了 1", "返信以外の発言 1"],
  );
});

test("a thread's saved files and diff notice keep their own rows between status lines", () => {
  const { items } = threadTimeline({
    view: view(),
    events: [
      event(1, "file.put", { thread: "worker", path: "worker/a.png" }),
      event(2, "report", { state: "review_ready" }),
      event(3, "thread.reviewed", { head: "a".repeat(40), checks: "確認" }),
      event(4, "thread.closed", { verdict: "adopted" }),
    ],
  });
  assert.deepEqual(
    statusRuns(items).map((block) => block.map((item) => item.seq)),
    [[1], [2], [3, 4]],
  );
});
