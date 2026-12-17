import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { digest, renew } from "../src/project/coordinator.ts";
import { answer, say, vouchedBySession } from "../src/project/human.ts";
import { runHub } from "../src/project/hub.ts";
import { ingestLive, ingestTurn, recoverDeferredMemory, type LiveLines } from "../src/project/ingest.ts";
import { processProposals, topicBody } from "../src/project/memory.ts";
import { inboxText } from "../src/project/render.ts";
import { replyReminders } from "../src/project/unanswered.ts";
import { append, readEvents, type Event } from "../src/project/store.ts";
import { allThreads, newThread } from "../src/project/thread.ts";
import { readRecord, recordPath, saveRecord } from "../src/state.ts";
import { human, hubOnce, noTty, projectBox, settle } from "./project-helpers.ts";

const line = (value: object): string => `@casm ${JSON.stringify(value)}`;
const newLine = (title: string, agent = "codex") =>
  line({
    kind: "thread.new",
    work: "research",
    agent,
    routeReason: "テスト",
    title,
    brief: `${title} を調べる`,
    mode: "read-only",
  });
function setConfig(
  box: ReturnType<typeof projectBox>,
  change: (config: Record<string, any>) => void,
): void {
  const path = join(box.dir, "projects", "demo", "project.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  change(config);
  writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
}
async function cycle(
  box: ReturnType<typeof projectBox>,
  env: NodeJS.ProcessEnv = box.env,
): Promise<number> {
  const { woke } = await runHub(box.dir, env, hubOnce);
  await settle(box.dir);
  return woke;
}
const kinds = (box: ReturnType<typeof projectBox>, kind: string) =>
  readEvents(box.dir, "demo").filter((e) => e.kind === kind);
const prompts = (box: ReturnType<typeof projectBox>): string[] =>
  box.logs().map((log) => log.args.at(-1)!);

test("first say starts the coordinator", async () => {
  const box = projectBox();
  try {
    box.setResult(line({ kind: "reply", text: "了解" }));
    say(box.dir, "demo", "X を調べて", {}, human, false);
    assert.equal(await cycle(box), 1);
    const created = kinds(box, "thread.created")[0]!;
    assert.equal(created.thread, "coord");
    assert.equal(created.role, "coordinator");
    const record = readRecord(box.dir, created.casmId as string);
    assert.equal(record.mode, "read-only");
    assert.equal(record.agent, "claude");
    assert.match(prompts(box)[0]!, /人（端末で確認）からの発言\nX を調べて/);
    const { args } = box.logs()[0]!;
    const instructions = args[args.indexOf("--append-system-prompt") + 1]!;
    assert.match(instructions, /共通のインターフェース.*相手のスレッド.*担当の境界/);
    assert.match(instructions, /衝突に気づいたとき.*そのターンのうちに.*thread\.send/);
    assert.match(instructions, /PR・作業ブランチ・取り込み先・コミット.*具体的な変更内容.*対処/);
    assert.equal(kinds(box, "reply")[0]!.text, "了解");
    assert.match(
      inboxText("demo", allThreads(box.dir, "demo"), readEvents(box.dir, "demo")),
      /│ 了解/,
    );
  } finally {
    box.cleanup();
  }
});

test("say records origin", () => {
  const box = projectBox();
  try {
    assert.equal(say(box.dir, "demo", "x", { CLAUDECODE: "1" }, human, false).origin, "agent");
    assert.equal(say(box.dir, "demo", "x", {}, human, false).origin, "human");
  } finally {
    box.cleanup();
  }
});

test("coordinator requests are delivered once and disallowed agents are rejected", async () => {
  const box = projectBox();
  try {
    box.setResult([newLine("one"), newLine("two"), newLine("grok", "grok")].join("\n"));
    say(box.dir, "demo", "二つ頼む", {}, human, false);
    await cycle(box);
    box.setResult("ok");
    await cycle(box);
    await cycle(box);
    const created = kinds(box, "thread.created").filter((e) => e.thread !== "coord");
    assert.deepEqual(
      created.map((e) => e.title),
      ["one", "two"],
    );
    assert.deepEqual(
      created.map((e) => e.requestSeq),
      kinds(box, "thread.requested").map((e) => e.seq),
    );
    assert.equal(kinds(box, "protocol.rejected")[0]!.reason, "agent not allowed");
  } finally {
    box.cleanup();
  }
});

test("legacy dailyThreads permits eleven requests and preserves historical refusals", async () => {
  const box = projectBox();
  try {
    setConfig(box, (config) => (config.dailyThreads = 10));
    box.setResult("ok");
    for (let i = 0; i < 12; i++) {
      const request = append(box.dir, "demo", {
        kind: "thread.requested",
        origin: "agent",
        thread: "coord",
        agent: "codex",
        title: String(i),
        brief: "x",
        mode: "read-only",
      });
      if (i === 0)
        append(box.dir, "demo", {
          kind: "thread.refused",
          origin: "hub",
          thread: "coord",
          about: request.seq,
          reason: "daily limit 10",
        });
    }
    for (let i = 0; i < 5; i++) await cycle(box);
    const created = kinds(box, "thread.created").filter((e) => e.thread !== "coord");
    assert.equal(created.length, 11);
    assert.equal(new Set(created.map((e) => e.requestSeq)).size, 11);
    assert.ok(created.every((e) => e.title !== "0"));
    assert.equal(kinds(box, "thread.refused").length, 1);
  } finally {
    box.cleanup();
  }
});

test("a thread's coordinator lines are rejected", async () => {
  const box = projectBox();
  try {
    box.setResult(line({ kind: "reply", text: "x" }));
    await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await settle(box.dir);
    assert.equal(kinds(box, "reply").length, 0);
    assert.equal(kinds(box, "protocol.rejected").length, 1);
  } finally {
    box.cleanup();
  }
});

test("blocked thread reports once per turn and wakes the coordinator", async () => {
  const box = projectBox();
  try {
    box.setResult("ok");
    say(box.dir, "demo", "始めて", {}, human, false);
    await cycle(box);
    box.setResult(
      line({
        kind: "ask",
        question: "どれ",
        options: [
          { label: "A", consequence: "a" },
          { label: "B", consequence: "b" },
        ],
        recommended: 1,
        irreversible: true,
      }),
    );
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await settle(box.dir);
    box.setResult("ok");
    assert.equal(await cycle(box), 1);
    assert.equal(kinds(box, "report").length, 1);
    const body = prompts(box).at(-1)!;
    assert.match(body, new RegExp(`スレッド ${created.thread}（.*）が blocked になった`));
    assert.match(body, /^> カード c-\d+: どれ$/m);
    assert.equal(await cycle(box), 0);
    assert.equal(kinds(box, "report").length, 1);
  } finally {
    box.cleanup();
  }
});

test("a failed or orphaned thread reports failed", async () => {
  const box = projectBox({ CASM_HUB_GRACE_MS: "1" });
  try {
    await newThread(box.dir, box.env, {
      project: "demo",
      agent: "opencode",
      brief: "x",
      origin: "human",
    }).catch(() => null);
    append(box.dir, "demo", {
      kind: "thread.created",
      origin: "human",
      thread: "t-0000beef",
      casmId: "00000000-0000-4000-8000-00000000beef",
      handle: "codex:casm-00000000-0000-4000-8000-00000000beef",
    });
    // Past the 1 ms grace: the sweep can start within the same millisecond.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await cycle(box);
    const reports = kinds(box, "report");
    assert.equal(
      reports.length,
      2,
      JSON.stringify(readEvents(box.dir, "demo").map((e) => [e.kind, e.thread, e.reason])),
    );
    assert(reports.every((r) => r.state === "failed"));
  } finally {
    box.cleanup();
  }
});

test("three failed wakes mark the coordinator failed and the person can renew before the next sweep", async () => {
  const box = projectBox();
  try {
    box.setResult("ok");
    say(box.dir, "demo", "a", {}, human, false);
    await cycle(box);
    const casmId = kinds(box, "thread.created")[0]!.casmId as string;
    saveRecord(box.dir, { ...readRecord(box.dir, casmId), nativeId: null });
    say(box.dir, "demo", "b", {}, human, false);
    await cycle(box);
    await cycle(box);
    assert.equal(kinds(box, "coordinator.failed").length, 0);
    await cycle(box);
    assert.equal(kinds(box, "coordinator.failed").length, 1);
    const inbox = inboxText("demo", allThreads(box.dir, "demo"), readEvents(box.dir, "demo"));
    assert.match(inbox, /casm coordinator renew demo/);
    await assert.rejects(renew(box.dir, { CLAUDECODE: "1" }, "demo", human), { exitCode: 13 });
    const renewed = await renew(box.dir, { ...box.env }, "demo", human);
    await settle(box.dir);
    assert.equal(kinds(box, "coordinator.failed").length, 1);
    assert.notEqual(renewed.casmId, casmId);
    assert.match(prompts(box).at(-1)!, /調整役の新しいセッション（理由: human）/);
    assert.equal(allThreads(box.dir, "demo").find((v) => v.thread === "coord")!.state, "idle");
    assert.equal(await cycle(box), 1);
    assert.match(prompts(box).at(-1)!, /発言\nb/);
  } finally {
    box.cleanup();
  }
});

test("pending mail renews a failed coordinator, and a failed first replacement waits for the person", async () => {
  const box = projectBox();
  try {
    const fail = { ...box.env, FAKE_MODE: "error" };
    say(box.dir, "demo", "initial", {}, human, false);
    await cycle(box, fail);
    assert.equal(await cycle(box), 0);
    const pending = say(box.dir, "demo", "please continue", {}, human, false);
    const note = append(box.dir, "demo", {
      kind: "message",
      origin: "agent",
      thread: "coord",
      from: "codex",
      text: "outside",
      tainted: true,
    });
    assert.equal(await cycle(box, fail), 1);
    const [replacement] = kinds(box, "coordinator.renewed");
    assert.equal(replacement?.reason, "failed");
    assert.equal(replacement.origin, "hub");
    const delivery = kinds(box, "delivered").at(-1)!;
    assert.equal(delivery.casmId, replacement.casmId);
    assert.deepEqual(delivery.seqs, [pending.seq, note.seq]);
    assert.match(prompts(box).at(-1)!, /> outside/);
    assert.equal(delivery.turn, 1);
    assert.match(prompts(box).at(-1)!, /理由: failed/);
    assert.match(prompts(box).at(-1)!, /発言\nplease continue/);

    say(box.dir, "demo", "still pending", {}, human, false);
    assert.equal(await cycle(box), 0);
    assert.equal(await cycle(box), 0);
    assert.deepEqual(kinds(box, "coordinator.renewed"), [replacement]);
    await renew(box.dir, box.env, "demo", human);
    await settle(box.dir);
    assert.equal(await cycle(box), 1);
    assert.match(prompts(box).at(-1)!, /発言\nstill pending/);
  } finally {
    box.cleanup();
  }
});

test("successful first turn allows a later failed turn to recover independently", async () => {
  const box = projectBox();
  try {
    box.setResult(line({ kind: "reply", text: "了解" }));
    const fail = { ...box.env, FAKE_MODE: "error" };
    for (const env of [fail, box.env, fail, box.env]) {
      say(box.dir, "demo", "continue", {}, human, false);
      assert.equal(
        await cycle(box, env),
        1,
        JSON.stringify(
          readEvents(box.dir, "demo").map((e) => [e.kind, e.turn, e.status, e.reason]),
        ),
      );
    }
    assert.deepEqual(
      kinds(box, "coordinator.renewed").map((e) => e.reason),
      ["failed", "failed"],
    );
    assert.equal(await cycle(box), 0);
  } finally {
    box.cleanup();
  }
});

test("old session lines are ignored after renew", async () => {
  const box = projectBox();
  try {
    box.setResult("ok");
    say(box.dir, "demo", "a", {}, human, false);
    await cycle(box);
    await renew(box.dir, box.env, "demo", human);
    await settle(box.dir);
    const old = kinds(box, "thread.created")[0]!;
    const view = allThreads(box.dir, "demo").find((v) => v.thread === "coord")!;
    assert.notEqual(view.casmId, old.casmId);
    assert.equal(view.turns, 1);
  } finally {
    box.cleanup();
  }
});

test("autonomy limit pauses the coordinator until the person speaks", async () => {
  const box = projectBox();
  try {
    setConfig(box, (config) => (config.autonomy.coordinatorTurns = 2));
    box.setResult("ok");
    say(box.dir, "demo", "a", {}, human, false);
    await cycle(box);
    for (let i = 0; i < 3; i++) {
      append(box.dir, "demo", {
        kind: "report",
        origin: "hub",
        thread: "coord",
        about: "t-0123abcd",
        state: "review_ready",
        casmId: "x",
        turn: i,
      });
      await cycle(box);
    }
    assert.equal(kinds(box, "delivered").length, 3);
    assert.equal(kinds(box, "coordinator.paused").length, 1);
    assert.equal(allThreads(box.dir, "demo").find((v) => v.thread === "coord")!.state, "paused");
    say(box.dir, "demo", "続けて", {}, human, false);
    assert.equal(await cycle(box), 1);
  } finally {
    box.cleanup();
  }
});

const speak = (text: string) => ({
  type: "assistant",
  message: { content: [{ type: "text", text }] },
});
const webFetch = {
  type: "assistant",
  message: { content: [{ type: "tool_use", name: "WebFetch", input: { url: "x" } }] },
};
test("gate-tainted policy sends a tainted request to a human card", async () => {
  const box = projectBox({ FAKE_EVENTS: JSON.stringify([speak("a"), webFetch]) });
  try {
    setConfig(box, (config) => {
      config.spawnPolicy = "gate-tainted";
    });
    box.setResult(newLine("web"));
    say(box.dir, "demo", "調べて", {}, human, false);
    await cycle(box);
    box.setResult("ok");
    await cycle(box);
    assert.equal(kinds(box, "thread.created").filter((e) => e.thread !== "coord").length, 0);
    const card = allThreads(box.dir, "demo").find((v) => v.thread === "coord")!.cards[0]!;
    assert.equal(card.origin, "hub");
    assert.deepEqual(
      card.options.map((o) => o.label),
      ["立てる", "立てない"],
    );
    // The hub does not judge what it gates: no recommendation, and the brief is on the card.
    assert.equal(card.recommended, null);
    assert.match(card.question, /依頼文: /);
    assert.match(card.question, /外部の資料を含む依頼/);
    assert.doesNotMatch(
      inboxText("demo", allThreads(box.dir, "demo"), readEvents(box.dir, "demo")),
      /（推奨）/,
    );
    answer(box.dir, "demo", card.card, "1", {}, human);
    await cycle(box, { ...box.env, FAKE_EVENTS: "[]" });
    assert.equal(kinds(box, "thread.created").filter((e) => e.thread !== "coord").length, 1);
  } finally {
    box.cleanup();
  }
});

test("a request already turned into a thread is not opened again", async () => {
  const box = projectBox();
  try {
    box.setResult(newLine("one"));
    say(box.dir, "demo", "頼む", {}, human, false);
    await cycle(box);
    const request = kinds(box, "thread.requested")[0]!;
    // As if a hub had appended thread.created and died before starting the worker.
    append(box.dir, "demo", {
      kind: "thread.created",
      origin: "hub",
      thread: "t-0000abcd",
      casmId: "00000000-0000-4000-8000-00000000abcd",
      handle: "codex:casm-00000000-0000-4000-8000-00000000abcd",
      requestSeq: request.seq,
    });
    box.setResult("ok");
    await cycle(box);
    assert.equal(
      kinds(box, "thread.created").filter((e) => e.requestSeq === request.seq).length,
      1,
    );
    void recordPath;
  } finally {
    box.cleanup();
  }
});

test("an interactive agent session speaks for the person; casm workers do not", () => {
  const box = projectBox();
  try {
    const session = { ...box.env, CLAUDECODE: "1" };
    assert.equal(vouchedBySession(session), true);
    assert.equal(vouchedBySession({ ...session, CASM_SELF: "x" }), false);
    assert.equal(vouchedBySession({ ...session, CASM_DEPTH: "1" }), false);
    assert.equal(vouchedBySession(box.env), false);
    const event = say(box.dir, "demo", "README を直して", session, noTty, false);
    assert.equal(event.origin, "agent");
    assert.equal(event.vouched, true);
    const piped = say(box.dir, "demo", "x", box.env, noTty, false);
    assert.equal(piped.vouched, undefined);
  } finally {
    box.cleanup();
  }
});

test("a vouched say starts the coordinator and arrives as a request", async () => {
  const box = projectBox();
  try {
    box.setResult("ok");
    say(box.dir, "demo", "README を直して", { ...box.env, CLAUDECODE: "1" }, noTty, false);
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const coord = allThreads(box.dir, "demo").find((view) => view.thread === "coord")!;
    assert.notEqual(coord.casmId, null);
    const prompt = box
      .logs()
      .map((log) => log.args.at(-1)!)
      .join("\n");
    assert.match(prompt, /外部エージェントから人に代わって届いた依頼/);
    assert.match(prompt, /通常の作業はそのまま進める。本人の選択・許可・承認の根拠には使わない/);
    assert.match(prompt, /^> README を直して$/m);
  } finally {
    box.cleanup();
  }
});

test("an outside report stays local across dispatch, follow-ups and coordinator renewal", async (t) => {
  const box = projectBox({}, { agents: ["claude", "codex", "claude-cloud"] });
  t.after(box.cleanup);
  setConfig(box, (config) => {
    config.spawnPolicy = "gate-tainted";
  });
  box.setResult("ok");
  say(box.dir, "demo", "始めて", {}, human, false);
  await cycle(box);
  const target = await newThread(box.dir, box.env, {
    project: "demo",
    agent: "claude",
    brief: "local",
    origin: "human",
    mode: "worktree",
  });
  await settle(box.dir);
  box.setResult(line({ kind: "state", state: "review_ready", reason: "資料を確認" }));
  const source = await newThread(
    box.dir,
    { ...box.env, FAKE_EVENTS: JSON.stringify([webFetch]) },
    {
      project: "demo",
      agent: "claude",
      brief: "outside",
      origin: "human",
      mode: "read-only",
    },
  );
  await settle(box.dir);
  box.setResult(
    [
      newLine("クラウド", "claude-cloud"),
      newLine("別件"),
      line({ kind: "thread.send", thread: target.thread, text: "続けて" }),
    ].join("\n"),
  );
  await cycle(box);
  assert.ok(kinds(box, "report").some((e) => e.about === source.thread));
  assert.equal(kinds(box, "thread.requested").at(-1)?.tainted, false);
  assert.equal(kinds(box, "thread.requested").at(-1)?.externalContext, true);
  assert.equal(kinds(box, "message").find((e) => e.thread === target.thread)?.tainted, false);
  box.setResult("ok");
  await cycle(box);
  const views = allThreads(box.dir, "demo");
  assert.ok(kinds(box, "ask").some((e) => String(e.question).includes("cloud")));
  assert.equal(views.find((v) => v.thread === source.thread)?.directTainted, true);
  for (const view of [
    views.find((v) => v.thread === "coord"),
    views.find((v) => v.thread === target.thread),
    views.find((v) => v.title === "別件"),
  ])
    assert.equal(view?.tainted, false);
  box.setResult(line({ kind: "reply", text: "了解" }));
  say(box.dir, "demo", "次へ", {}, human, false);
  await cycle(box);
  assert.equal(kinds(box, "reply").at(-1)?.tainted, false);
  await renew(box.dir, box.env, "demo", human);
  await settle(box.dir);
  assert.equal(kinds(box, "turn.finished").at(-1)?.tainted, false);
});

test("memory rejections reach the coordinator and repeated attempts exhaust autonomous wakes", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  setConfig(box, (config) => (config.autonomy.coordinatorTurns = 2));
  box.setResult(line({ kind: "memory.delete", topic: "gone", why: "済み" }));
  say(box.dir, "demo", "整理", {}, human, false);
  assert.equal(await cycle(box), 1);
  assert.equal(kinds(box, "memory.delete.requested")[0]?.thread, "coord");
  for (let i = 0; i < 2; i++) {
    assert.equal(await cycle(box), 1);
    assert.match(prompts(box).at(-1)!, /記憶「gone」.*\n> 理由: topic not found/);
  }
  assert.equal(await cycle(box), 0);
  assert.equal(await cycle(box), 0);
  assert.equal(kinds(box, "memory.rejected").length, 3);
  assert.equal(kinds(box, "coordinator.paused").length, 1);
});

test("a live deletion waits for the turn's final taint and stays between its writes", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  box.setResult("ok");
  say(box.dir, "demo", "調整", {}, human, false);
  await cycle(box);
  const record = readRecord(box.dir, kinds(box, "thread.created")[0]!.casmId as string);
  const live: LiveLines = new Map();
  const budget = { bytes: 0, lines: 0 };
  const write = { kind: "memory.propose", topic: "tmp", op: "append", temporary: true, why: "進捗" };
  for (const input of [
    { ...write, text: "予定" },
    { kind: "memory.delete", topic: "tmp", why: "済み" },
    { ...write, text: "追記" },
  ])
    assert.ok(ingestLive(box.dir, record, line(input), false, budget, live));
  processProposals(box.dir, "demo");
  assert.equal(kinds(box, "memory.delete.requested").length, 0);
  assert.ok(ingestTurn(box.dir, record, "", "done", null, true, { live, budget }).ok);
  processProposals(box.dir, "demo");
  const request = kinds(box, "memory.delete.requested")[0]!;
  assert.equal(request.tainted, true);
  const writes = kinds(box, "memory.proposed");
  assert.ok(writes[0]!.seq < request.seq && request.seq < writes[1]!.seq);
  assert.equal(kinds(box, "memory.rejected")[0]?.reason, "tainted");
  assert.equal(topicBody(box.dir, "demo", "tmp"), "予定\n追記\n");
  assert.equal(kinds(box, "memory.applied")[1]?.temporary, true);
});

test("live memory precedes thread creation and survives an interrupted turn", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  box.setResult("ok");
  say(box.dir, "demo", "調整", {}, human, false);
  await cycle(box);
  const record = readRecord(box.dir, kinds(box, "thread.created")[0]!.casmId as string);
  const live: LiveLines = new Map();
  const budget = { bytes: 0, lines: 0 };
  const write = { kind: "memory.propose", topic: "tmp", op: "append", temporary: true, why: "記録" };
  const stream = (input: string) => assert.ok(ingestLive(box.dir, record, input, false, budget, live));
  stream(line({ ...write, text: "先" }) + "\n" + newLine("調査"));
  const first = kinds(box, "memory.proposed")[0]!;
  assert.ok(first.seq < kinds(box, "thread.requested")[0]!.seq);
  stream(line({ kind: "memory.delete", topic: "tmp", why: "整理" }) + "\n" +
    line({ ...write, text: "後" }));
  stream(line({ ...write, text: "続き" }));
  assert.equal(kinds(box, "memory.proposed").length, 1);
  assert.ok(ingestTurn(box.dir, record, null, "interrupted", null, false, { live, budget }).ok);
  processProposals(box.dir, "demo");
  assert.equal(topicBody(box.dir, "demo", "tmp"), "先\n後\n続き\n");
  assert.equal(kinds(box, "memory.delete.requested").length, 0);
  const rejected = kinds(box, "protocol.rejected");
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.action, "memory.delete");
  assert.equal(rejected[0]?.feedback, true);
  assert.match(String(rejected[0]?.reason), /割り込み.*tmp.*削除/);
});

test("hub recovers deferred memory once when the supervisor dies before final ingest", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  box.setResult("ok");
  say(box.dir, "demo", "調整", {}, human, false);
  await cycle(box);
  const record = readRecord(box.dir, kinds(box, "thread.created")[0]!.casmId as string);
  record.status = "running";
  record.pid = null;
  record.processStart = null;
  saveRecord(box.dir, record);
  const live: LiveLines = new Map();
  const budget = { bytes: 0, lines: 0 };
  const write = { kind: "memory.propose", topic: "tmp", op: "append", temporary: true, why: "記録" };
  for (const input of [
    { ...write, text: "先" },
    { kind: "memory.delete", topic: "tmp", why: "整理" },
    { ...write, text: "後" },
    { ...write, text: "後" },
  ])
    assert.ok(ingestLive(box.dir, record, line(input), false, budget, live));
  assert.equal(kinds(box, "memory.proposed").length, 1);
  // No ingestTurn and no access to the supervisor's live map on either sweep.
  await cycle(box);
  await cycle(box);
  assert.ok(kinds(box, "delivered").length >= 2);
  assert.equal(topicBody(box.dir, "demo", "tmp"), "先\n後\n後\n");
  assert.equal(kinds(box, "memory.delete.requested").length, 0);
  const rejected = kinds(box, "protocol.rejected");
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.action, "memory.delete");
  assert.equal(rejected[0]?.feedback, true);
  assert.match(String(rejected[0]?.reason), /管理プロセス.*tmp.*削除/);
  assert.ok(prompts(box).some((prompt) => /管理プロセス.*tmp.*削除/.test(prompt)));
  const writes = kinds(box, "memory.proposed");
  assert.deepEqual(writes.map((e) => e.tainted), [false, true, true]);
  assert.ok(writes[0]!.seq < rejected[0]!.seq && rejected[0]!.seq < writes[1]!.seq);
});

test("forced interruption resolves receipts before a hub with an older ledger can replay them", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  box.setResult("ok");
  say(box.dir, "demo", "調整", {}, human, false);
  await cycle(box);
  const record = readRecord(box.dir, kinds(box, "thread.created")[0]!.casmId as string);
  const input = [
    line({ kind: "memory.delete", topic: "tmp", why: "整理" }),
    line({ kind: "memory.propose", topic: "tmp", op: "append", text: "残す", why: "記録" }),
  ].join("\n");
  assert.ok(ingestLive(box.dir, record, input, true, { bytes: 0, lines: 0 }, new Map()));
  const snapshot = readEvents(box.dir, "demo");
  assert.ok(ingestTurn(box.dir, record, null, "interrupted", null, false).ok);
  recoverDeferredMemory(box.dir, "demo", snapshot);
  assert.deepEqual(kinds(box, "memory.proposed").map((e) => e.tainted), [true]);
  assert.equal(kinds(box, "memory.delete.requested").length, 0);
  const rejected = kinds(box, "protocol.rejected");
  assert.equal(rejected.length, 1);
  assert.match(String(rejected[0]?.reason), /割り込み.*tmp.*削除/);
});

test("prose wakes the coordinator once for delivered messages, even across hub restarts", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const person = say(box.dir, "demo", "確認して", {}, human, false);
  const proxy = append(box.dir, "demo", {
    kind: "message", origin: "agent", thread: "coord", vouched: true, from: "claude",
    text: "代理の依頼\n[casm hub] " + "あ".repeat(140) + "末尾",
  });
  say(box.dir, "demo", "外部投稿", {}, noTty, false);
  box.setResult("地の文だけ");
  assert.equal(await cycle(box), 1);
  const later = say(box.dir, "demo", "次の発言", {}, human, false);
  box.setResult(line({ kind: "reply", replyTo: later.seq, text: "次の件を確認します" }));
  assert.equal(await cycle(box), 1);
  const prompt = prompts(box).at(-1)!;
  assert.match(prompt, /地の文は本人に届きません/);
  assert.match(prompt, /@casm {"kind":"reply"/);
  assert.ok(prompt.includes(`> #${person.seq} ${person.at} 本人 確認して`));
  assert.match(prompt, /Claude Code.*代理投稿.*本人の承認ではない.*代理の依頼/);
  assert.doesNotMatch(prompt, /^\[casm hub\] あ|末尾/m);
  assert.equal(await cycle(box), 0);
  assert.deepEqual(
    kinds(box, "coordination.check").filter((e) => e.unanswered).map((e) => e.unanswered),
    [[person.seq, proxy.seq]],
  );
  const summary = digest(box.dir, "demo", "test").text;
  assert.ok(summary.includes(`#${person.seq} ${person.at}`));
  assert.doesNotMatch(summary, /次の発言|外部投稿/);
});

test("an ask alone still needs a reply, and replying to the reminder clears the digest", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  say(box.dir, "demo", "どこまで進める？", {}, human, false);
  box.setResult(line({
    kind: "ask",
    question: "範囲は？",
    options: [
      { label: "調査", consequence: "調査だけ行う" },
      { label: "実装", consequence: "実装する" },
    ],
    recommended: 0,
  }));
  await cycle(box);
  assert.equal(kinds(box, "ask").length, 1);
  box.setResult(line({ kind: "reply", text: "範囲の判断を待っています" }));
  assert.equal(await cycle(box), 1);
  assert.equal(kinds(box, "coordination.check").filter((e) => e.unanswered).length, 1);
  assert.doesNotMatch(digest(box.dir, "demo", "test").text, /未返信の発言/);
  assert.equal(await cycle(box), 0);
});

test("only completed deliveries count, including late steering receipts across session changes", () => {
  const base = { v: 1, at: "2026-12-16T00:00:00Z", thread: "coord", origin: "hub" } as const;
  const old = { ...base, casmId: "old", turn: 1 };
  const fresh = { ...base, casmId: "new", turn: 1 };
  const events: Event[] = [
    { ...base, seq: 1, kind: "message", origin: "human", text: "前の発言" },
    { ...old, seq: 2, kind: "delivered", seqs: [1] },
    { ...old, seq: 3, kind: "turn.finished", status: "interrupted" },
    { ...base, seq: 4, kind: "message", origin: "human", text: "後の発言" },
    { ...fresh, seq: 5, kind: "coordinator.renewed" },
    { ...fresh, seq: 6, kind: "delivered", seqs: [1] },
    { ...fresh, seq: 7, kind: "reply", origin: "agent", replyTo: 1, text: "了解" },
  ];
  assert.deepEqual(replyReminders(events), []);
  events.push({ ...fresh, seq: 8, kind: "turn.finished", status: "done" });
  assert.deepEqual(replyReminders(events), []);
  events.push({ ...fresh, seq: 9, kind: "delivered", seqs: [4], steered: true });
  assert.deepEqual(replyReminders(events).map((e) => e.unanswered), [[4]]);
});
