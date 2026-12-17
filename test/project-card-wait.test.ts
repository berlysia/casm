import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { wakeBody } from "../src/project/body.ts";
import { recordMessage } from "../src/project/human.ts";
import { decisionsOf, decisionPolicy, deriveThread } from "../src/project/derive.ts";
import { runHub } from "../src/project/hub.ts";
import { ingestLive, ingestTurn, type LiveLines } from "../src/project/ingest.ts";
import { BYTE_LIMIT } from "../src/project/protocol.ts";
import { append, readConfig, readEvents } from "../src/project/store.ts";
import { newThread } from "../src/project/thread.ts";
import { requireRecord } from "../src/run.ts";
import { parentRecord } from "./helpers.ts";
import { hubOnce, projectBox, settle } from "./project-helpers.ts";

const line = (value: object) => "@casm " + JSON.stringify(value);
const post = (text: string) => line({ kind: "post", text });
const blocked = (reason: string) =>
  line({
    kind: "state",
    state: "blocked",
    waitFor: "human",
    task: "選択肢を確認",
    steps: "質問カード",
    result: "カードに回答",
    cardOnly: true,
    reason,
  });
const ready = line({ kind: "state", state: "review_ready", reason: "実装済み" });
const ask = line({
  kind: "ask",
  question: "進めますか",
  options: [
    { label: "はい", consequence: "進む" },
    { label: "いいえ", consequence: "止まる" },
  ],
  recommended: 0,
});

function fixture(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  const handle = parentRecord(dir, null);
  const record = requireRecord(dir, handle);
  const thread = "t-00000001";
  record.project = { name: "demo", role: "thread", thread };
  append(dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread,
    handle,
    casmId: record.casmId,
  });
  const live: LiveLines = new Map();
  const budget = { lines: 0, bytes: 0 };
  const stream = (text: string, root = dir) => ingestLive(root, record, text, false, budget, live);
  function finish(text: string) {
    assert.ok(ingestTurn(dir, record, text, "done", null, false, { live, budget }).ok);
    const all = readEvents(dir, "demo");
    const view = deriveThread(all, thread, () => record);
    const views = new Map([[thread, view]]);
    const wake = wakeBody("demo", thread, view.undelivered, new Map(), views, all);
    return { all, view, body: wake.text };
  }
  function current(all = readEvents(dir, "demo")) {
    return deriveThread(all, thread, () => record);
  }
  function queue() {
    const all = readEvents(dir, "demo");
    const views = [current(all), deriveThread(all, "coord", () => null)];
    return decisionsOf(all, views, decisionPolicy(readConfig(dir, "demo"), all)).items;
  }
  return { stream, finish, dir, thread, queue, current };
}

test("a live wait report followed by review_ready prompts the worker without rejection", (t) => {
  const { stream, finish } = fixture(t);
  assert.ok(stream(post("カードの答え待ちです。推奨案で進めます。")));
  const { view, body } = finish(ready);
  assert.equal(view.undelivered.length, 1);
  assert.equal(view.rejected, 0);
  assert.match(body, /未回答の質問カード.*ask/);
});

test("hub wakes Codex once even if it repeats the same wait report", async (t) => {
  const box = projectBox({
    FAKE_EVENTS: JSON.stringify([
      { type: "item.completed", item: { type: "agent_message", text: post("カードの答え待ち") } },
    ]),
  });
  t.after(box.cleanup);
  box.setResult(ready);
  await newThread(box.dir, box.env, {
    project: "demo",
    agent: "codex",
    brief: "x",
    origin: "human",
    mode: "read-only",
  });
  await settle(box.dir);
  assert.deepEqual(await runHub(box.dir, box.env, hubOnce), { woke: 1 });
  await settle(box.dir);
  assert.match(box.logs().at(-1)!.args.at(-1)!, /\[casm hub\] 回答待ち.*未回答の質問カード.*ask/);
  assert.deepEqual(await runHub(box.dir, box.env, hubOnce), { woke: 0 });
});

for (const reason of ["質問カードの回答を待っています", "本人の回答待ち", "カード2件の返答待ち"]) {
  test("detects a blocked wait without an open question: " + reason, (t) => {
    const { finish } = fixture(t);
    assert.match(finish(blocked(reason)).body, /未回答の質問カード.*ask/);
  });
}

test("a later question in the same turn satisfies a live wait report", (t) => {
  const { stream, finish } = fixture(t);
  assert.ok(stream(post("カードの回答待ち")));
  const { view } = finish(ask);
  assert.equal(view.cards.length, 1);
  assert.equal(view.undelivered.length, 0);
});

test("another worker's question and a hub card do not mask a missing question", (t) => {
  const { dir, thread, finish } = fixture(t);
  const question = JSON.parse(ask.slice(6));
  append(dir, "demo", { ...question, thread: "t-00000002", origin: "agent" });
  append(dir, "demo", { ...question, thread, origin: "hub" });
  assert.match(finish(blocked("回答待ち")).body, /未回答の質問カード.*ask/);
});

test("an answer after the wait report resolves it before turn end", (t) => {
  const { dir, thread, stream, finish } = fixture(t);
  assert.ok(stream(ask + "\n" + post("カードの回答待ち")));
  const question = readEvents(dir, "demo").find((e) => e.kind === "ask")!;
  append(dir, "demo", {
    kind: "card.answered",
    origin: "human",
    thread,
    card: `c-${question.seq}`,
    option: 1,
  });
  assert.doesNotMatch(finish(ready).body, /未回答の質問カード.*ask/);
});

test("settings, negation, past waits, quotations and another worker's cards do not wake the worker", (t) => {
  const { finish } = fixture(t);
  const { view } = finish([
    post("カードの回答待ちではありません。"),
    post("カードの回答待ちでしたが、解決しました。"),
    post("「カードの答え待ち」と表示します。"),
    post("別の担当がカードの回答を待っています。"),
    line({ ...work, reason: "本人の設定待ち" }),
  ].join("\n"));
  assert.equal(view.undelivered.length, 0);
});

test("a failed live append leaves a rejection only for lines missing from the final answer", (t) => {
  const { stream, finish, dir } = fixture(t);
  const echo = post("再掲");
  assert.equal(stream([ask, echo].join("\n"), join(dir, "unavailable")), false);
  const { all, body } = finish(echo.replace("@casm", "@pedum"));
  assert.equal(all.filter((e) => e.kind === "post").length, 1);
  assert.equal(all.filter((e) => e.kind === "ask").length, 0);
  const rejected = all.filter((e) => e.kind === "protocol.rejected");
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]!.bytes, Buffer.byteLength(ask));
  assert.doesNotMatch(JSON.stringify(rejected), /進めますか/);
  assert.match(body, /質問カード（ask）.*途中.*最終回答/);
});

test("a report can mention sending cards and waiting in separate sentences", (t) => {
  const { finish } = fixture(t);
  const { body } = finish(post("質問カードを2件出しました。本人の回答待ちです。"));
  assert.match(body, /未回答の質問カード.*ask/);
});

test("a closed question from before the report cannot mask a new wait", (t) => {
  const { dir, thread, stream, finish } = fixture(t);
  assert.ok(stream(ask));
  const question = readEvents(dir, "demo").find((e) => e.kind === "ask")!;
  append(dir, "demo", {
    kind: "card.withdrawn",
    origin: "agent",
    thread,
    card: `c-${question.seq}`,
  });
  assert.match(finish(blocked("回答待ち")).body, /未回答の質問カード.*ask/);
});

test("each final echo recovers only one failed live occurrence", (t) => {
  const { stream, finish, dir } = fixture(t);
  const repeated = post("繰り返し");
  assert.ok(stream(repeated));
  const twice = repeated + "\n" + repeated;
  assert.equal(stream(twice, join(dir, "unavailable")), false);
  const { all } = finish(twice);
  assert.equal(all.filter((e) => e.kind === "post").length, 2);
  assert.equal(all.filter((e) => e.kind === "protocol.rejected").length, 1);
});

test("a successful opposite spelling covers exactly one failed live occurrence", (t) => {
  const { stream, finish, dir } = fixture(t);
  assert.equal(stream(ask + "  ", join(dir, "unavailable")), false);
  assert.ok(stream(ask.replace("@casm", "@pedum")));
  const { all } = finish(ask);
  assert.equal(all.filter((e) => e.kind === "ask").length, 1);
  assert.equal(all.filter((e) => e.kind === "protocol.rejected").length, 0);
});

test("two failed live occurrences need two opposite successes to clear both rejections", (t) => {
  const { stream, finish, dir } = fixture(t);
  const old = post("再掲");
  const next = old.replace("@casm", "@pedum");
  assert.equal(stream(old + "\n" + old, join(dir, "unavailable")), false);
  assert.ok(stream(next));
  const { all } = finish("");
  assert.equal(all.filter((e) => e.kind === "post").length, 1);
  assert.equal(all.filter((e) => e.kind === "protocol.rejected").length, 1);
});

for (const live of [false, true]) {
  for (const invalid of ["NBSP", "over budget"]) {
    const source = live ? "live" : "final";
    test(`${invalid} in ${source} output cannot hide a valid opposite marker`, (t) => {
      const { stream, finish } = fixture(t);
      const raw = post("照合対象");
      const next = raw.replace("@casm", "@pedum");
      const first = post("先行");
      const bad =
        invalid === "NBSP"
          ? raw.replace("@casm ", "@casm \u00a0")
          : raw + " ".repeat(BYTE_LIMIT - Buffer.byteLength(first + raw) + 1);
      const start = first + "\n" + bad;
      if (live) assert.ok(stream(start));
      const { all } = finish(live ? next : start + "\n" + next);
      const errors = all.filter((e) => e.kind === "protocol.rejected");
      assert.equal(errors.length, 1);
      assert.equal(
        errors[0]!.reason,
        invalid === "NBSP" ? "not JSON" : `more than ${BYTE_LIMIT} bytes in one turn`,
      );
      assert.equal(errors[0]!.bytes, Buffer.byteLength(bad));
      assert.doesNotMatch(JSON.stringify(errors), /照合対象/);
      assert.deepEqual(all.filter((e) => e.kind === "post").map((e) => e.text), ["先行", "照合対象"]);
    });
  }
}

test("an oversized live line cannot hide a shorter marker in a later chunk", (t) => {
  const { stream, finish } = fixture(t);
  const raw = post("短縮");
  assert.ok(stream(raw + " ".repeat(BYTE_LIMIT)));
  assert.ok(stream(raw.replace("@casm", "@pedum")));
  const { all } = finish("");
  assert.equal(all.filter((e) => e.kind === "post").length, 1);
  assert.equal(all.filter((e) => e.kind === "protocol.rejected").length, 1);
});

test("replaying an oversized live line and its shorter correction records each once", (t) => {
  const { stream, finish } = fixture(t);
  const raw = post("再掲");
  const both = raw + " ".repeat(BYTE_LIMIT) + "\n" + raw;
  assert.ok(stream(both));
  const { all } = finish(both);
  assert.equal(all.filter((e) => e.kind === "post").length, 1);
  assert.equal(all.filter((e) => e.kind === "protocol.rejected").length, 1);
});

test("an indented live marker cannot consume a valid final line", (t) => {
  const { stream, finish } = fixture(t);
  const raw = post("字下げ");
  assert.ok(stream("  " + raw));
  const { all } = finish(raw);
  assert.equal(all.filter((e) => e.kind === "post").length, 1);
  assert.equal(all.filter((e) => e.kind === "protocol.rejected").length, 1);
});

test("the worker gets instructions for fixing an indented marker", (t) => {
  const { finish } = fixture(t);
  assert.match(finish("  " + post("字下げ")).body, /行頭に @casm と半角空白/);
});

test("an indented thread marker is rejected once without consuming a valid echo", (t) => {
  const { stream, finish } = fixture(t);
  const old = "  " + post("字下げ") + " ";
  const next = "\t" + post("最終").replace("@casm", "@pedum");
  assert.ok(stream(old));
  const { all } = finish([old, old.trim(), next].join("\n"));
  assert.deepEqual(all.filter((e) => e.kind === "post").map((e) => e.text), ["字下げ"]);
  const errors = all.filter((e) => e.kind === "protocol.rejected");
  assert.deepEqual(errors.map((e) => e.reason), ["misplaced prefix", "misplaced prefix"]);
  assert.deepEqual(errors.map((e) => e.bytes), [Buffer.byteLength(old), Buffer.byteLength(next)]);
});

test("pair old and new live posts across chunks and final echoes by occurrence", (t) => {
  const { stream, finish } = fixture(t);
  const old = post("同じ内容");
  const next = old.replace("@casm", "@pedum");
  assert.ok(stream(" " + post("字下げ") + "\n" + next));
  assert.ok(stream(old));
  assert.ok(stream(next));
  const { all } = finish([old, next, next, old].join("\n"));
  assert.deepEqual(all.filter((e) => e.kind === "post").map((e) => e.text), ["同じ内容", "同じ内容"]);
});

function pairs(text: string) {
  const old = post(text);
  const next = old.replace("@casm", "@pedum");
  return [old, next, next, old].join("\n");
}

test("interleaved pairs are collapsed just once in each live or final batch", (t) => {
  const { stream, finish } = fixture(t);
  assert.ok(stream(pairs("live")));
  const { all } = finish(pairs("final"));
  assert.deepEqual(all.filter((e) => e.kind === "post").map((e) => e.text), [
    "live", "live", "final", "final",
  ]);
});

const work = {
  kind: "state", state: "blocked", waitFor: "human", reason: "端末での確認待ち",
  task: "検証を実行", steps: "README の検証手順", result: "成否とログ",
};

for (const field of ["task", "steps", "result"] as const)
  test("human wait returns a correction for missing " + field, (t) => {
    const { finish, stream } = fixture(t);
    const invalid = line({ ...work, [field]: undefined });
    assert.ok(stream(invalid));
    const { all, view, body } = finish(invalid);
    assert.equal(all.some((e) => e.kind === "state"), false);
    assert.equal(view.undelivered.filter((e) => e.humanWaitCorrection).length, 1);
    assert.match(body, new RegExp("「" + field + "」を直して"));
  });

test("human work stays in decisions across card answers and messages until its result", (t) => {
  const { dir, thread, finish, queue } = fixture(t);
  const { view } = finish(ask + "\n" + line(work));
  const seq = view.humanWork!.seq;
  assert.deepEqual(queue().map((item) => item.kind), ["ask", "stop"]);
  append(dir, "demo", {
    kind: "card.answered", origin: "human", thread, card: view.cards[0]!.card, option: 1,
  });
  const proof = { assurance: "tty" } as const;
  recordMessage(dir, "demo", thread, "手順について質問", proof);
  assert.equal(queue().length, 1);
  const [item] = queue();
  assert.ok(item?.kind === "stop" && item.humanWork?.seq === seq);
  assert.equal(item.reason, work.task);
  const send = () => recordMessage(dir, "demo", thread, "成功", proof, { workResult: seq });
  assert.throws(
    () => recordMessage(dir, "demo", thread, "古い結果", proof, { workResult: seq - 1 }),
    /更新された/,
  );
  assert.equal(send().text, "成功");
  assert.deepEqual(queue(), []);
  assert.throws(send, /すでに結果/);
});

function resumedWork(t: TestContext) {
  const f = fixture(t);
  const { dir, thread, finish } = f;
  const { view } = finish(line(work));
  const turn = { thread, casmId: view.casmId, turn: view.turns + 1 };
  const proof = { assurance: "tty" } as const;
  const question = recordMessage(dir, "demo", thread, "手順について質問", proof);
  append(dir, "demo", { ...turn, kind: "delivered", origin: "hub", seqs: [question.seq] });
  return {
    ...f,
    declare: (fields: object) =>
      append(dir, "demo", { ...turn, kind: "state", origin: "agent", ...fields }),
    result: () =>
      recordMessage(dir, "demo", thread, "成功", proof, { workResult: view.humanWork!.seq }),
    end: () => append(dir, "demo", { ...turn, kind: "turn.finished", origin: "hub", status: "done" }),
  };
}

test("human work repeated before the result stays resolved when the turn finishes", (t) => {
  const { queue, declare, result, end } = resumedWork(t);
  assert.equal(queue().length, 1);
  declare(work);
  assert.equal(queue().length, 1);
  result();
  assert.deepEqual(queue(), []);
  end();
  assert.deepEqual(queue(), []);
});

test("human work declared after the result starts a new wait", (t) => {
  const { current, declare, result, end } = resumedWork(t);
  result();
  const next = declare(work);
  end();
  assert.equal(current().humanWork?.start, next.seq);
});

for (const state of ["review_ready", "idle"])
  test("human work blocks automatic closure after " + state, (t) => {
    const { current, declare, end, result } = resumedWork(t);
    if (state === "review_ready") declare({ state });
    end();
    assert.equal(current().state, "blocked");
    assert.equal(current().waitFor, "human");
    result();
    assert.equal(current().state, state);
  });

test("human work coexists with a spawn limit card", (t) => {
  const { dir, queue, result } = resumedWork(t);
  append(dir, "demo", {
    ...JSON.parse(ask.slice(6)),
    thread: "coord",
    origin: "hub",
    spawnRequests: [1, 2],
    recommended: null,
    irreversible: false,
  });
  assert.deepEqual(queue().map((item) => item.kind), ["stop", "ask"]);
  result();
  assert.deepEqual(queue().map((item) => item.kind), ["ask"]);
});

test("card-only human wait does not add a separate task", (t) => {
  const { finish, queue } = fixture(t);
  finish(ask + "\n" + blocked("回答待ち"));
  assert.deepEqual(queue().map((item) => item.kind), ["ask"]);
});

test("human wait correction wakes the worker once and explains how to repair it", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  box.setResult(line({ ...work, steps: "　" }));
  await newThread(box.dir, box.env, {
    project: "demo",
    agent: "codex",
    brief: "x",
    origin: "human",
    mode: "read-only",
  });
  await settle(box.dir);
  assert.deepEqual(await runHub(box.dir, box.env, hubOnce), { woke: 1 });
  await settle(box.dir);
  const prompt = box.logs().at(-1)!.args.at(-1)!;
  assert.match(prompt, /「steps」を直してください/);
  assert.match(prompt, /本人待ちの報告を受理できません/);
  assert.deepEqual(await runHub(box.dir, box.env, hubOnce), { woke: 0 });
});
