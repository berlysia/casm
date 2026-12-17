import assert from "node:assert/strict";
import { test } from "node:test";
import { read } from "../src/project/protocol.ts";

const line = (value: object): string => `@casm ${JSON.stringify(value)}`;
const ask = (options: object[], recommended = 0, question = "どうする") =>
  line({ kind: "ask", question, options, recommended });
const opt = (label: string) => ({ label, consequence: "起きること" });

test("each kind is read and removed from the text", () => {
  const text = [
    "前置き",
    line({ kind: "post", text: "調べた\n二行目" }),
    line({ kind: "progress", items: [{ text: "a", status: "done" }] }),
    ask([opt("A"), opt("B")], 1),
    line({ kind: "state", state: "review_ready", reason: "済" }),
    "後書き",
  ].join("\n");
  const result = read(text, "thread");
  assert.deepEqual(
    result.events.map((e) => e.kind),
    ["post", "progress", "ask", "state"],
  );
  assert.equal(result.rejected.length, 0);
  assert.equal(result.rest, "前置き\n後書き");
});

test("an ask may say its step cannot be undone", () => {
  const result = read(
    line({
      kind: "ask",
      question: "q",
      options: [opt("A"), opt("B")],
      recommended: 0,
      irreversible: true,
    }),
    "thread",
  );
  assert.equal(result.rejected.length, 0);
  assert.equal(result.events[0]?.irreversible, true);
});

test("malformed cards and states are rejected", () => {
  const bad = [
    ask([opt("A")]),
    ask([opt("A"), opt("B"), opt("C"), opt("D"), opt("E")]),
    ask([opt("A"), opt("B"), opt("C")], 3),
    ask([opt("A"), opt("B")], 0.5),
    line({
      kind: "ask",
      question: "q",
      options: [opt("A"), opt("B")],
      recommended: 0,
      irreversible: "yes",
    }),
    line({ kind: "state", state: "done" }),
    line({ kind: "state", state: "working" }),
    line({ kind: "post", text: "x", extra: 1 }),
    line({ kind: "post", text: "" }),
    "@casm not-json",
    line({ kind: "nope" }),
  ];
  const result = read(bad.join("\n"), "thread");
  assert.equal(result.events.length, 0);
  assert.equal(result.rejected.length, bad.length);
  assert.equal(result.rest, "");
  for (const rejection of result.rejected)
    assert.equal(Object.keys(rejection).toSorted().join(), "bytes,reason");
});

test("control, bidi and invisible characters and hub marks are rejected", () => {
  const cases = [
    ask([opt("\u001b[2J"), opt("B")]),
    line({ kind: "post", text: "a\rb" }),
    line({ kind: "post", text: "a\u202eb" }),
    line({ kind: "post", text: "a\u200bb" }),
    line({ kind: "post", text: "a\u0085b" }),
    ask([opt("A（推奨）"), opt("B")]),
    ask([opt("A"), opt("B（閉じた）")]),
    line({ kind: "state", state: "blocked", reason: "a\nb" }),
  ];
  for (const text of cases) assert.equal(read(text, "thread").events.length, 0, text);
  assert.equal(read(line({ kind: "post", text: "a\nb" }), "thread").events.length, 1);
});

test("every line terminator splits candidates", () => {
  for (const sep of ["\r", "\r\n", "\u2028", "\u2029", "\u0085"]) {
    const result = read(`x${sep}${line({ kind: "post", text: "y" })}`, "thread");
    assert.equal(result.events.length, 1, JSON.stringify(sep));
    assert.equal(result.rest, "x");
  }
});

test("the 21st line and the 256 KiB budget are rejected", () => {
  const many = Array.from({ length: 21 }, (_, i) => line({ kind: "post", text: `p${i}` }));
  const result = read(many.join("\n"), "thread");
  assert.equal(result.events.length, 20);
  assert.deepEqual(
    result.rejected.map((r) => r.reason),
    ["more than 20 lines in one turn"],
  );
  const big = Array.from({ length: 12 }, () => line({ kind: "post", text: "あ".repeat(8000) }));
  const sized = read(big.join("\n"), "thread");
  assert.equal(sized.events.length, 10);
  assert.equal(sized.rejected.length, 2);
  assert.match(sized.rejected[0]!.reason, /bytes in one turn/);
});

test("coordinator replies preserve both indented spellings", () => {
  const old = "  " + line({ kind: "post", text: "例" });
  const text = [old, old.replace("@casm", "@pedum")].join("\n");
  const result = read(text, "coordinator");
  assert.equal(result.rest, text);
  assert.deepEqual(result.events, []);
});

test("a candidate must start the line", () => {
  const result = read(`see ${line({ kind: "post", text: "y" })}`, "thread");
  assert.equal(result.events.length, 0);
  assert.equal(result.rejected.length, 0);
  assert.match(result.rest, /^see @casm/);
});

test("coordinator kinds only from the coordinator", () => {
  const coordinatorLines = [
    line({ kind: "reply", text: "返事" }),
    line({
      kind: "thread.new",
      work: "impl",
      agent: "codex",
      title: "t",
      brief: "b",
      mode: "worktree",
    }),
    line({ kind: "thread.send", thread: "t-0123abcd", text: "x" }),
  ].join("\n");
  assert.equal(read(coordinatorLines, "coordinator").events.length, 3);
  const asThread = read(coordinatorLines, "thread");
  assert.equal(asThread.events.length, 0);
  assert.equal(asThread.rejected.length, 3);
  const threadLines = [
    line({ kind: "post", text: "途中経過" }),
    line({ kind: "state", state: "blocked" }),
  ].join("\n");
  assert.equal(read(threadLines, "coordinator").rejected.length, 2);
  assert.equal(
    read(
      line({
        kind: "thread.new",
        work: "impl",
        agent: "codex",
        title: "t",
        brief: "b",
        mode: "in-place",
      }),
      "coordinator",
    ).events.length,
    0,
  );
});

test("the coordinator and a thread ask with a card and take back only by card id", () => {
  const asked = read(ask([opt("A"), opt("B")], 1), "coordinator");
  assert.equal(asked.rejected.length, 0);
  assert.equal(asked.events[0]!.kind, "ask");
  const withdraw = { kind: "ask.withdraw", card: "c-12", reason: "返信で答えが届いた" };
  for (const role of ["coordinator", "thread"] as const) {
    assert.deepEqual(read(line(withdraw), role).events, [withdraw]);
    assert.equal(
      read(line({ kind: "ask.withdraw", card: "c-12" }), role).rejected[0]!.reason,
      "missing reason",
    );
    for (const card of ["12", "c-0", "c-1x", "t-0123abcd"])
      assert.equal(
        read(line({ ...withdraw, card }), role).rejected[0]!.reason,
        "bad card: card id",
      );
  }
  assert.equal(read(line({ ...withdraw, reason: "" }), "coordinator").rejected.length, 1);
});

test("review requires a coordinator, a full head and nonempty checks", () => {
  const review = {
    kind: "thread.reviewed",
    thread: "t-abcdef12",
    head: "a".repeat(40),
    checks: "報告・検査・画面・衝突を確認",
  };
  assert.deepEqual(read(line(review), "coordinator").events, [review]);
  assert.equal(read(line(review), "thread").events.length, 0);
  for (const bad of [
    { head: "a".repeat(8) },
    { head: "x".repeat(40) },
    { checks: " " },
    { at: "fake" },
  ])
    assert.equal(read(line({ ...review, ...bad }), "coordinator").rejected.length, 1);
});

test("memory deletion is coordinator-only and temporary is an optional boolean on writes", () => {
  const remove = { kind: "memory.delete", topic: "build", why: "完了" };
  const write = { ...remove, kind: "memory.propose", op: "append", text: "記録" };
  assert.deepEqual(read(line(remove), "coordinator").events, [remove]);
  assert.equal(read(line(remove), "thread").rejected.length, 1);
  for (const bad of [{ ...remove, topic: "../x" }, { ...remove, why: "" },
    { ...remove, temporary: true }, { ...write, temporary: "true" }])
    assert.equal(read(line(bad), "coordinator").rejected.length, 1);
  for (const temporary of [true, false])
    assert.deepEqual(read(line({ ...write, temporary }), "thread").events, [{ ...write, temporary }]);
});
