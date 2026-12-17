import assert from "node:assert/strict";
import { test } from "node:test";
import type { Card, ThreadView } from "../src/project/derive.ts";
import type { Event } from "../src/project/store.ts";
import { idTarget, idTargets } from "../src/project/web/client/model/links.ts";
import { postHash, postSeq } from "../src/project/web/client/model/routes.ts";
import { coordinatorTimeline, shownIn } from "../src/project/web/client/model/timeline.ts";
import { postPlace } from "../src/project/web/history.ts";

const at = "2026-12-07T08:00:00Z";

function card(seq: number, thread: string, answered: Card["answered"] = null): Card {
  return {
    card: `c-${seq}`,
    seq,
    thread,
    question: "閉じる対象をどこまでにするか",
    options: [
      { label: "絞る", consequence: "a" },
      { label: "全部", consequence: "b" },
    ],
    recommended: 0,
    cardSha256: "x",
    origin: "agent",
    about: null,
    tainted: false,
    irreversible: false,
    proceeding: false,
    answered,
    withdrawn: null,
  };
}
function owner(thread: string, title: string, cards: Card[], state: ThreadView["state"] = "idle") {
  return {
    thread,
    title,
    state,
    role: thread === "coord" ? ("coordinator" as const) : ("thread" as const),
    cards,
  };
}

test("an id in a post names a thread or a card this project knows", () => {
  const chosen = { option: 1, label: "絞る", seq: 33, at };
  const owners = [
    owner("coord", "調整役", [card(40, "coord"), card(30, "coord", chosen)]),
    owner("t-0be1d0c3", "判定の手直し", [card(50, "t-0be1d0c3")], "done"),
  ];
  assert.deepEqual(idTarget("t-0be1d0c3", owners), {
    kind: "thread",
    id: "t-0be1d0c3",
    label: "スレッド「判定の手直し」を開く",
    badge: { text: "完了", tone: "settled" },
  });
  const open = idTarget("c-40", owners);
  assert.equal(open?.kind === "card" && open.open, true);
  assert.match(open!.label, /^調整役の未回答の質問へ移動: 閉じる対象/);
  const answered = idTarget("c-30", owners);
  assert.equal(answered?.kind === "card" && answered.open, false);
  assert.match(answered!.label, /^調整役の質問へ移動/);
  // A card whose thread ended can no longer be answered here, but still opens.
  const ended = idTarget("c-50", owners);
  assert.equal(ended?.kind === "card" && ended.open, false);
  assert.match(ended!.label, /^「判定の手直し」の質問へ移動/);
  for (const unknown of ["t-ffffffff", "c-99", "coord"])
    assert.equal(idTarget(unknown, owners), null);
});

test("an id carries where its card or thread stands now", () => {
  const chosen = { option: 2, label: "全部", seq: 33, at };
  const withdrawn = { ...card(60, "coord"), withdrawn: 61 };
  const owners = [
    owner("coord", "調整役", [card(40, "coord"), card(30, "coord", chosen), withdrawn]),
    owner("t-00000001", "作業", [], "working"),
    owner("t-00000002", "確認", [], "review_ready"),
    owner("t-00000003", "済み", [], "done"),
  ];
  const badge = (id: string, displayOf?: (t: string) => string | undefined) =>
    idTarget(id, owners, displayOf)!.badge;
  assert.deepEqual(badge("c-40"), { text: "未回答", tone: "open" });
  assert.deepEqual(badge("c-30"), { text: "回答済み 2", detail: "全部", tone: "settled" });
  assert.deepEqual(badge("c-60"), { text: "取り下げ", tone: "settled" });
  assert.deepEqual(badge("t-00000001"), { text: "作業中", tone: "plain" });
  assert.deepEqual(badge("t-00000002"), { text: "確認待ち", tone: "open" });
  assert.deepEqual(badge("t-00000003"), { text: "完了", tone: "settled" });
  // Lists show the diagnosed state (a blocked thread with an open card waits for an answer).
  assert.deepEqual(badge("t-00000001", () => "awaiting_answer"), {
    text: "回答待ち",
    tone: "open",
  });
});

test("an answer in the person's own words reads as on the card's note", () => {
  const owners = [
    owner("coord", "調整役", [
      card(70, "coord", { option: null, label: null, text: "どちらでもない", seq: 71, at }),
      card(72, "coord", { option: 1, label: "絞る", text: "ただし急がない", seq: 73, at }),
    ]),
  ];
  assert.deepEqual(idTarget("c-70", owners)!.badge, { text: "回答済み 自由記述", tone: "settled" });
  assert.deepEqual(idTarget("c-72", owners)!.badge, {
    text: "回答済み 1",
    detail: "絞る＋自由記述",
    tone: "settled",
  });
});

test("the known ids stay the same text until a link would show something else", () => {
  const owners = () => [
    owner("coord", "調整役", [card(40, "coord")]),
    owner("t-0be1d0c3", "判定の手直し", []),
  ];
  const before = idTargets(owners());
  assert.equal(idTargets(owners()), before);
  assert.deepEqual(Object.keys(JSON.parse(before) as object).toSorted(), ["c-40", "t-0be1d0c3"]);
  const answered = owners();
  answered[0]!.cards[0]!.answered = { option: 1, label: "絞る", seq: 41, at };
  assert.notEqual(idTargets(answered), before);
});

test("a post's permanent address names its conversation and seq", () => {
  assert.equal(postHash("my app", "coord", 41), "#/p/my%20app?seq=41");
  assert.equal(postHash("demo", "t-0be1d0c3", 7), "#/p/demo/t/t-0be1d0c3?seq=7");
  assert.equal(postSeq({ seq: 41 }), 41);
  assert.equal(postSeq({ seq: "41" }), 41);
  for (const seq of [0, -1, 1.5, "x", "", undefined, null])
    assert.equal(postSeq({ seq }), undefined);
});

test("the coordinator's own question waits in its conversation until answered", () => {
  const coord = {
    ...owner("coord", "調整役", [card(40, "coord")], "blocked"),
    agent: "claude",
    createdSeq: null,
    undelivered: [],
  } as unknown as ThreadView;
  const base = { v: 1, at, origin: "agent", thread: "coord" } as const;
  const events: Event[] = [
    { ...base, seq: 41, kind: "reply", text: "カード c-40 へのお返事を待っています" },
    { ...base, seq: 42, kind: "card.withdrawn", card: "c-39", reason: "返信で届いた" },
  ];
  const conversation = coordinatorTimeline({ threads: [coord] }, { view: coord, events });
  assert.deepEqual(
    conversation.waitingCards.map((c) => c.card),
    ["c-40"],
  );
  assert.deepEqual(
    conversation.items.map((item) => item.kind),
    ["card", "message", "divider"],
  );
  const notice = conversation.items.at(-1)!;
  assert.equal(
    notice.kind === "divider" && notice.text,
    "調整役が質問 c-39 を取り下げました: 返信で届いた",
  );
});

test("a post's number names the conversations that hold it", () => {
  const worker = "t-0be1d0c3";
  const log = (seq: number, kind: string, data: Partial<Event> = {}): Event => ({
    seq,
    at,
    kind,
    origin: "agent",
    thread: "coord",
    v: 1,
    ...data,
  });
  const events = [
    log(1, "reply", { text: "始めます" }),
    log(2, "post", { thread: worker, text: "途中です" }),
    log(3, "report", { about: worker, state: "review_ready" }),
    log(4, "message", { origin: "human", text: "やめます" }),
    log(5, "message.withdrawn", { origin: "human", about: 4 }),
  ];
  assert.deepEqual(postPlace(events, 1), {
    seq: 1,
    kind: "reply",
    threads: ["coord"],
    detail: false,
  });
  assert.deepEqual(postPlace(events, 2)?.threads, [worker]);
  // A report is a line in both conversations, the coordinator's first.
  assert.deepEqual(postPlace(events, 3)?.threads, ["coord", worker]);
  assert.equal(postPlace(events, 4)?.detail, true);
  assert.equal(postPlace(events, 5)?.detail, true);
  assert.equal(postPlace(events, 6), null);
});

test("a link knows whether a conversation shows the event it names", () => {
  for (const kind of ["reply", "post", "message", "report", "card.answered", "file.put"])
    assert.equal(shownIn(kind), "conversation", kind);
  for (const kind of ["delivered", "progress", "queue.claimed"])
    assert.equal(shownIn(kind), "detail", kind);
  assert.equal(shownIn("thread.handed"), "nowhere");
});
