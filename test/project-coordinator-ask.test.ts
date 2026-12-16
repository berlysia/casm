import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { reminderLines } from "../src/project/body.ts";
import { deliverySummary } from "../src/project/coordinator.ts";
import { cardsOf, deriveThread, visible } from "../src/project/derive.ts";
import { answer } from "../src/project/human.ts";
import { ingestTurn } from "../src/project/ingest.ts";
import { append, readEvents } from "../src/project/store.ts";
import { coordinatorRejection } from "../src/project/thread-state.ts";
import { recordLookup } from "../src/project/thread.ts";
import { requireRecord } from "../src/run.ts";
import { saveRecord } from "../src/state.ts";
import { cli, parentRecord } from "./helpers.ts";
import { human, projectBox } from "./project-helpers.ts";

const line = (value: object) => "@casm " + JSON.stringify(value);
const question = {
  kind: "ask",
  question: "承認なしで閉じる対象をどこまでにするか",
  options: [
    { label: "レビューと調査だけ", consequence: "実装の失敗を見落とさない" },
    { label: "全種類", consequence: "一覧が片づきやすい" },
  ],
  recommended: 0,
};

function fixture(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  const handle = parentRecord(dir, null);
  const coord = requireRecord(dir, handle);
  coord.project = { name: "demo", thread: "coord", role: "coordinator" };
  coord.nativeId = coord.casmId;
  coord.cwd = box.repo;
  append(dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: "coord",
    role: "coordinator",
    handle,
    casmId: coord.casmId,
  });
  saveRecord(dir, coord);
  const events = () => readEvents(dir, "demo");
  return {
    dir,
    events,
    run(...protos: object[]) {
      const before = events().at(-1)!.seq;
      assert.ok(ingestTurn(dir, coord, protos.map(line).join("\n"), "done", null, false).ok);
      return events().filter((e) => e.seq > before && e.kind !== "turn.finished");
    },
    card(seq: number) {
      return cardsOf(visible(events())).get(`c-${seq}`)!;
    },
  };
}

test("the coordinator's question is a card that waits for the person", (t) => {
  const f = fixture(t);
  const [ask] = f.run(question);
  assert.equal(ask?.kind, "ask");
  assert.equal(ask?.thread, "coord");
  assert.equal(ask?.origin, "agent");
  const card = f.card(ask!.seq);
  // It never goes on with the recommendation, so even that answer has to reach the coordinator.
  assert.equal(card.proceeding, false);
  const view = deriveThread(f.events(), "coord", recordLookup(f.dir));
  assert.deepEqual(
    view.cards.map((c) => c.card),
    [card.card],
  );
  const listed = new RegExp(`未回答の自分の問い[^\\n]*\\n> ${card.card} 承認なしで閉じる対象`);
  assert.match(deliverySummary(f.dir, "demo"), listed);

  answer(f.dir, "demo", card.card, "1", {}, human);
  const answered = f
    .events()
    .filter((e) => e.kind === "card.answered" || e.kind === "card.relayed");
  // The coordinator takes its own answer; there is no thread to relay it from.
  assert.deepEqual(
    answered.map((e) => e.kind),
    ["card.answered"],
  );
  const after = deriveThread(f.events(), "coord", recordLookup(f.dir));
  assert.deepEqual(
    after.undelivered.map((e) => e.kind),
    ["card.answered"],
  );
  assert.doesNotMatch(deliverySummary(f.dir, "demo"), /未回答の自分の問い/);
});

test("a reminder never reaches the person; the hub tells its writer where the card stands", (t) => {
  const f = fixture(t);
  const [ask] = f.run(question);
  const id = `c-${ask!.seq}`;
  const [reminded] = f.run({ kind: "ask.remind", card: id });
  assert.equal(reminded?.kind, "card.reminded");
  assert.equal(reminded?.card, id);
  // Nothing new for the coordinator to wake on, and nothing for the person.
  assert.deepEqual(deriveThread(f.events(), "coord", recordLookup(f.dir)).undelivered, []);
  const [unknown] = f.run({ kind: "ask.remind", card: "c-9999" });
  assert.equal(unknown?.reason, "unknown card");
  const lines = () => {
    const view = deriveThread(f.events(), "coord", recordLookup(f.dir));
    // The fixture ingests every reply as the session's turn 1; a wake reads the last turn's lines.
    return reminderLines(f.events(), { ...view, turns: 1 }, cardsOf(visible(f.events())));
  };
  f.run({ kind: "ask.remind", card: id });
  assert.equal(lines().length, 1);
  assert.match(lines()[0]!, new RegExp(`催促したカード ${id} は未回答`));
  assert.match(lines()[0]!, /^> カード c-\d+: 承認なしで閉じる対象/m);
  assert.match(lines()[0]!, /^> 1\. レビューと調査だけ — 実装の失敗を見落とさない$/m);
  answer(f.dir, "demo", id, "2", {}, human);
  // Read from the ledger at the wake, not when the reminder was written.
  assert.match(lines()[0]!, /は回答済み（seq \d+ で選択肢 2「全種類」）。未回答と書かず/);
  // An answer in words alone is answered all the same.
  const [other] = f.run(question);
  const words = `c-${other!.seq}`;
  answer(f.dir, "demo", words, null, {}, human, "どちらでもない");
  f.run({ kind: "ask.remind", card: words });
  assert.ok(lines().some((l) => new RegExp(`${words} は回答済み（seq \\d+ で文で答えた）`).test(l)));
});

test("a post's number from the window reads that one post from the terminal", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const text = "カード c-40 を待っています";
  append(box.dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: "coord",
    role: "coordinator",
  });
  const reply = append(box.dir, "demo", { kind: "reply", origin: "agent", thread: "coord", text });
  const read = (...args: string[]) => cli(box.env, ["thread", "read", "demo", "coord", ...args]);
  const one = await read("--seq", String(reply.seq), "--json");
  assert.equal(one.code, 0, one.stderr);
  assert.equal((JSON.parse(one.stdout) as { text: string }).text, text);
  const plain = await read("--seq", String(reply.seq));
  assert.match(plain.stdout, new RegExp(`^\\[seq ${reply.seq}\\] \\S+ reply agent ${text}\\n$`));
  const missing = await read("--seq", "9999");
  assert.equal(missing.code, 3);
  assert.match(missing.stderr, /No post #9999 in coord/);
  assert.equal((await read("--seq", "#12")).code, 2);
});

test("the coordinator takes back only its own open question", (t) => {
  const f = fixture(t);
  const [ask] = f.run(question);
  const id = `c-${ask!.seq}`;
  append(f.dir, "demo", {
    kind: "ask",
    origin: "hub",
    thread: "coord",
    about: 1,
    question: "立てるか",
    options: [
      { label: "立てる", consequence: "x" },
      { label: "立てない", consequence: "y" },
    ],
    recommended: null,
    irreversible: false,
  });
  const gate = `c-${f.events().at(-1)!.seq}`;

  const [refused] = f.run({ kind: "ask.withdraw", card: gate, reason: "不要" });
  assert.equal(refused?.kind, "protocol.rejected");
  assert.equal(refused?.reason, "not your open card");
  assert.match(coordinatorRejection(refused!), /自分で出した未回答のカード/);

  const [withdrawn] = f.run({ kind: "ask.withdraw", card: id, reason: "人が返信で答えた" });
  assert.equal(withdrawn?.kind, "card.withdrawn");
  assert.equal(withdrawn?.card, id);
  assert.equal(f.card(ask!.seq).withdrawn, withdrawn!.seq);
  assert.equal(f.card(Number(gate.slice(2))).withdrawn, null);
  assert.throws(() => answer(f.dir, "demo", id, "1", {}, human), /Card withdrawn/);

  const [again] = f.run({ kind: "ask.withdraw", card: id, reason: "もう一度" });
  assert.equal(again?.reason, "not your open card");
});

test("a thread takes back only its own open card, and an answer first wins", (t) => {
  const f = fixture(t);
  const coordAsk = f.run(question)[0]!;
  function worker(id: string) {
    const handle = parentRecord(f.dir, null);
    const record = requireRecord(f.dir, handle);
    record.project = { name: "demo", thread: id, role: "thread" };
    record.nativeId = record.casmId;
    append(f.dir, "demo", {
      kind: "thread.created",
      origin: "hub",
      thread: id,
      role: "thread",
      handle,
      casmId: record.casmId,
    });
    saveRecord(f.dir, record);
    return (...protos: object[]) => {
      const before = f.events().at(-1)!.seq;
      assert.ok(ingestTurn(f.dir, record, protos.map(line).join("\n"), "done", null, false).ok);
      return f.events().filter((e) => e.seq > before && e.kind !== "turn.finished");
    };
  }
  const a = worker("t-0000000a");
  const b = worker("t-0000000b");
  const [mine] = a(question);
  const [other] = b(question);
  const [answeredFirst] = a(question);
  const id = (e: { seq: number } | undefined) => `c-${e!.seq}`;
  const withdraw = (card: string) => ({ kind: "ask.withdraw", card, reason: "方針が変わった" });

  // Another thread's card and the coordinator's stay.
  for (const card of [id(other), id(coordAsk)]) {
    const [refused] = a(withdraw(card));
    assert.equal(refused?.kind, "protocol.rejected");
    assert.equal(refused?.reason, "not your open card");
  }
  assert.equal(f.card(other!.seq).withdrawn, null);
  assert.equal(f.card(coordAsk.seq).withdrawn, null);

  const [withdrawn] = a(withdraw(id(mine)));
  assert.equal(withdrawn?.kind, "card.withdrawn");
  assert.equal(withdrawn?.thread, "t-0000000a");
  assert.equal(withdrawn?.reason, "方針が変わった");
  assert.equal(f.card(mine!.seq).withdrawn, withdrawn!.seq);
  assert.throws(() => answer(f.dir, "demo", id(mine), "1", {}, human), /Card withdrawn/);
  const view = deriveThread(f.events(), "t-0000000a", recordLookup(f.dir));
  assert.deepEqual(
    view.cards.filter((c) => c.answered === null && c.withdrawn === null).map((c) => c.card),
    [id(answeredFirst)],
  );

  // The person's answer came first: the withdrawal is refused and the answer stands.
  answer(f.dir, "demo", id(answeredFirst), "2", {}, human);
  const [late] = a(withdraw(id(answeredFirst)));
  assert.equal(late?.reason, "card already answered");
  assert.match(coordinatorRejection(late!), /人が先に答えています/);
  assert.equal(f.card(answeredFirst!.seq).withdrawn, null);
  assert.equal(f.card(answeredFirst!.seq).answered?.option, 2);
});
