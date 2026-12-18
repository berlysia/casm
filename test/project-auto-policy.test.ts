import assert from "node:assert/strict";
import { test } from "node:test";
import { agyToolUse } from "../src/adapters/agy.ts";
import { taints } from "../src/board.ts";
import { processRequests } from "../src/project/coordinator.ts";
import {
  append,
  policyOf,
  projectPath,
  readConfig,
  readEvents,
  setVerify,
  setPolicy,
} from "../src/project/store.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { decisionPolicy, decisionsOf, deliveryAutomation } from "../src/project/derive.ts";
import { hostCheckGate, hostCheckKey, withdrawHostCheck } from "../src/project/host-check.ts";
import { recordTarget } from "../src/project/human.ts";
import { prepareDelivery, resumeDeliveries } from "../src/project/delivery.ts";
import { startVerifies, VERIFY_CONFIG_INVALID, verifyOf } from "../src/project/verify.ts";
import { snapshot } from "../src/worktree.ts";
import { readRecord, saveRecord } from "../src/state.ts";
import { cli, git, parentRecord, until } from "./helpers.ts";
import { requireRecord } from "../src/run.ts";
import { ingestLive } from "../src/project/ingest.ts";
import { putFromBranch } from "../src/project/files.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { allThreads, newThread } from "../src/project/thread.ts";
import { projectBox, settle } from "./project-helpers.ts";

const outside = (tool: string) =>
  taints({ nativeId: null, tools: null, texts: [], toolUses: [agyToolUse(tool, {})] });

test("agy session planning is local, unknown tools remain tainted", () => {
  assert.equal(outside("update_steps"), false);
  assert.equal(outside("unknown_tool"), true);
});

test("a tainted request launches locally, keeps its floor, and a subsequent direct read is observed", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  box.setResult('@casm {"kind":"post","text":"ready"}');
  for (const direct of [false, true]) {
    const config = readConfig(box.dir, "demo");
    append(box.dir, "demo", {
      kind: "thread.requested",
      origin: "agent",
      thread: "coord",
      title: "test",
      brief: "local",
      agent: "claude",
      mode: "read-only",
      tainted: true,
    });
    const env = {
      ...box.env,
      FAKE_EVENTS: JSON.stringify(
        direct
          ? [
              {
                type: "assistant",
                message: { content: [{ type: "tool_use", name: "WebFetch", input: {} }] },
              },
            ]
          : [],
      ),
    };
    assert.equal(await processRequests(box.dir, env, "demo", config), 1);
    await settle(box.dir);
    const view = allThreads(box.dir, "demo").at(-1)!;
    assert.equal(view.tainted, true);
    assert.equal(view.directTainted, direct);
    assert.equal(view.inheritedTainted, true);
    const events = readEvents(box.dir, "demo").filter((e) => e.thread === view.thread);
    assert.equal(events.find((e) => e.kind === "thread.created")?.taintSource, "inherited");
    assert.equal(
      events.find((e) => e.kind === "turn.finished")?.taintSource,
      direct ? "direct" : "inherited",
    );
  }
});

test("tainted routed cloud, manual requests and the autonomous launch limit create durable gates", async (t) => {
  const box = projectBox({}, { agents: ["claude-cloud", "claude"] });
  t.after(box.cleanup);
  const config = readConfig(box.dir, "demo");
  const policy = policyOf(config);
  assert.deepEqual(policy, {
    spawnPolicy: "auto",
    autonomousSpawnLimit: 12,
    delivery: { mode: "manual" },
    coordinatorTurns: 10,
  });
  const configure = (spawnPolicy: typeof policy.spawnPolicy) => {
    const c = readConfig(box.dir, "demo");
    setPolicy(
      box.dir,
      "demo",
      { ...policy, spawnPolicy, autonomousSpawnLimit: 1 },
      { assurance: "tty" },
      { ...c, policyRevision: c.policyRevision ?? 0 },
    );
  };
  configure("auto");
  const ask = (agent: string, tainted = false) =>
    append(box.dir, "demo", {
      kind: "thread.requested",
      origin: "agent",
      thread: "coord",
      agent,
      mode: "read-only",
      title: "test",
      brief: "local",
      tainted,
      workKind: "code",
      size: "small",
    });
  const run = () => processRequests(box.dir, box.env, "demo", readConfig(box.dir, "demo"));
  const cloud = ask("auto", true);
  await run();
  assert.match(
    String(
      readEvents(box.dir, "demo").find((e) => e.kind === "ask" && e.about === cloud.seq)?.question,
    ),
    /cloud/,
  );
  ask("claude");
  const limited = ask("claude");
  assert.equal(await run(), 1);
  await settle(box.dir);
  assert.match(
    String(
      readEvents(box.dir, "demo").find((e) => e.kind === "ask" && e.about === limited.seq)
        ?.question,
    ),
    /上限/,
  );
  assert.equal(await run(), 0);
  configure("manual");
  const manual = ask("claude");
  await run();
  assert.match(
    String(
      readEvents(box.dir, "demo").find((e) => e.kind === "ask" && e.about === manual.seq)?.question,
    ),
    /手動/,
  );
  assert.equal(readEvents(box.dir, "demo").filter((e) => e.kind === "ask").length, 3);
});

function enableAuto(w: Awaited<ReturnType<typeof fixture>>) {
  const config = readConfig(w.dir, "demo");
  return setPolicy(
    w.dir,
    "demo",
    { ...policyOf(config), delivery: { mode: "auto" } },
    { assurance: "tty" },
    { ...config, policyRevision: config.policyRevision ?? 0 },
  );
}

test("automatic delivery rechecks an integrated head and serializes approvals through cleanup", async (t) => {
  const w = await fixture(t);
  enableAuto(w);
  const second = await newThread(
    w.dir,
    { ...w.env, FAKE_WRITE: "second.txt" },
    {
      project: "demo",
      origin: "human",
      agent: "codex",
      brief: "second",
      mode: "worktree",
    },
  );
  await settle(w.dir);
  w.advance("advanced");
  const config = setVerify(w.dir, "demo", { command: ["node", "-e", "process.exit(0)"] });
  const run = (over = {}) =>
    resumeDeliveries(w.dir, "demo", allThreads(w.dir, "demo"), { ...w.env, ...over });
  const secondHead = () => readRecord(w.dir, second.casmId).worktree!.head;
  const original = secondHead();
  // Reverse the input order. A dependent waiting for delivery puts the first thread back ahead.
  const waiter = {
    ...w.view(),
    thread: "t-aaaaaaaa",
    state: "waiting" as const,
    after: [w.thread],
    waitDelivery: true,
  };
  resumeDeliveries(w.dir, "demo", [...allThreads(w.dir, "demo").reverse(), waiter], w.env);
  assert.notEqual(readRecord(w.dir, w.casmId).worktree?.head, w.tree.head);
  assert.equal(secondHead(), original);
  assert.equal(w.events().filter((e) => e.kind === "delivery.approved").length, 0);
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 10000);
  run({ WAIT_CHECKS: "1" });
  run({ WAIT_CHECKS: "1" });
  const approvals = w.events().filter((e) => e.kind === "delivery.approved");
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]?.origin, "hub");
  assert.equal(w.view().delivery?.stage, "checks");
  assert.deepEqual(deliveryAutomation(w.events(), w.view(), "auto", true, false), {
    state: "running",
  });
  startVerifies(w.dir, w.env, "demo", config, allThreads(w.dir, "demo"));
  assert.equal(verifyOf(w.events(), second.thread), null);
  assert.equal(secondHead(), original);
  run();
  assert.equal(w.view().state, "done");
  assert.equal(existsSync(w.tree.path), false);
  assert.equal(w.remote(), "");
  assert.equal(git(w.repo, "branch", "--list", w.tree.branch), "");
  assert.equal(w.events().filter((e) => e.kind === "delivery.approved").length, 1);
  run();
  assert.notEqual(secondHead(), original);
  startVerifies(w.dir, w.env, "demo", config, allThreads(w.dir, "demo"));
  await until(() => verifyOf(w.events(), second.thread)?.state === "passed", 10000);
  assert.equal(verifyOf(w.events(), second.thread)?.commit, secondHead());
});

test("review checks wait only for approvals to the same destination", async (t) => {
  const w = await fixture(t);
  const second = await newThread(
    w.dir,
    { ...w.env, FAKE_WRITE: "second.txt" },
    { project: "demo", origin: "human", agent: "codex", brief: "second", mode: "worktree" },
  );
  await settle(w.dir);
  const config = setVerify(w.dir, "demo", { command: ["node", "--version"] });
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 10000);
  w.approve(w.plan().id);
  const check = () => startVerifies(w.dir, w.env, "demo", config, allThreads(w.dir, "demo"));
  // A review already queued before approval must yield its place to other destinations.
  const queued = hostCheckKey(w.dir, "demo", second.thread, "review");
  const other = hostCheckKey(w.dir, "demo", "t-bbbbbbbb", "review");
  hostCheckGate(w.dir, queued, "review", Date.now() - 1000);
  check();
  assert.equal(verifyOf(w.events(), second.thread), null);
  assert.equal(hostCheckGate(w.dir, other, "review"), null);
  withdrawHostCheck(other);
  recordTarget(w.dir, "demo", second.thread, "old", { assurance: "tty" });
  check();
  await until(() => verifyOf(w.events(), second.thread)?.state === "passed", 10000);
});

for (const mode of ["auto", "manual", "held", "awaiting approval", "exhausted"] as const) {
  test("a conflict after the review report returns once without publishing: " + mode, async (t) => {
    const w = await fixture(t);
    if (mode === "auto" || mode === "exhausted") enableAuto(w);
    if (mode === "held") {
      enableAuto(w);
      append(w.dir, "demo", {
        kind: "delivery.hold",
        origin: "human",
        thread: w.thread,
        hold: true,
      });
    }
    if (mode === "exhausted") {
      for (let i = 0; i < 2; i++) {
        const message = append(w.dir, "demo", {
          kind: "message",
          origin: "hub",
          thread: w.thread,
          reviewReturn: true,
          reviewConflict: true,
          text: "earlier return",
        });
        append(w.dir, "demo", {
          kind: "delivered",
          origin: "hub",
          thread: w.thread,
          seqs: [message.seq],
        });
      }
    }
    append(w.dir, "demo", {
      kind: "report",
      origin: "hub",
      thread: "coord",
      about: w.thread,
      state: "review_ready",
      casmId: w.casmId,
      turn: w.view().turns,
    });
    if (mode === "awaiting approval") {
      append(w.dir, "demo", {
        kind: "thread.reviewed",
        origin: "agent",
        from: "coord",
        thread: w.thread,
        head: w.tree.head,
        checks: "ready",
      });
      assert.equal(w.view().delivery?.review?.head, w.tree.head);
      const policy = policyOf(readConfig(w.dir, "demo"));
      assert.equal(decisionsOf(w.events(), [w.view()], policy).counts.delivery, 1);
    }
    const base = w.advance("out.txt");
    w.run();
    w.run();
    assert.ok(!w.events().some((e) => e.kind === "delivery.approved"));
    if (mode === "exhausted") {
      const stopped = w.events().filter((e) => e.stage === "stopped");
      assert.equal(stopped.length, 1);
      assert.match(String(stopped[0]?.reason), /衝突の自動展開は2回/);
      assert.equal(git(w.tree.path, "ls-files", "-u"), "");
      assert.equal(w.remote(), "");
      return;
    }
    assert.equal(w.view().delivery?.stage, "conflict");
    assert.equal(w.events().filter((e) => e.reviewConflict === true).length, 1);
    assert.equal(git(w.tree.path, "rev-parse", "MERGE_HEAD"), base);
    assert.equal(git(w.tree.path, "rev-parse", "HEAD"), w.tree.head);
    assert.equal(w.remote(), "");
  });
}

test("a deferred read-only conflict explains why the hub skipped expansion", async (t) => {
  const w = await fixture(t);
  const record = readRecord(w.dir, w.casmId);
  saveRecord(w.dir, { ...record, agent: "agy", write: false, agyReadOnlyFallback: true });
  append(w.dir, "demo", {
    kind: "report",
    origin: "hub",
    thread: "coord",
    about: w.thread,
    state: "review_ready",
    casmId: w.casmId,
    turn: w.view().turns,
    conflictDeferred: true,
  });
  w.advance("out.txt");
  assert.throws(() => prepareDelivery(w.dir, "demo", w.thread, w.env, true), /衝突の確認/);
  const deferred = w.events().find((e) => e.kind === "delivery.deferred");
  assert.match(String(deferred?.reason), /読み取り専用のため、.*衝突を自動で展開しませんでした/);
  assert.match(String(deferred?.reason), /書き込める担当に衝突の解消を依頼/);
  assert.equal(w.view().delivery?.stage, "review");
  assert.equal(git(w.tree.path, "ls-files", "-u"), "");
});

test("a conflict held back by pending input records its reason once and expands once delivered", async (t) => {
  const w = await fixture(t);
  append(w.dir, "demo", {
    kind: "report",
    origin: "hub",
    thread: "coord",
    about: w.thread,
    state: "review_ready",
    casmId: w.casmId,
    turn: w.view().turns,
  });
  const message = append(w.dir, "demo", {
    kind: "message",
    origin: "human",
    thread: w.thread,
    text: "あとで読む",
  });
  const base = w.advance("out.txt");
  const prepare = () =>
    assert.throws(() => prepareDelivery(w.dir, "demo", w.thread, w.env, true), /衝突の確認/);
  prepare();
  prepare();
  const deferred = w.events().filter((e) => e.kind === "delivery.deferred");
  assert.equal(deferred.length, 1);
  assert.match(String(deferred[0]?.reason), /未配達の入力/);
  assert.equal(w.view().delivery?.stage, "review");
  assert.equal(w.events().filter((e) => e.reviewConflict === true).length, 0);
  append(w.dir, "demo", { kind: "delivered", origin: "hub", thread: w.thread, seqs: [message.seq] });
  prepare();
  assert.equal(w.events().filter((e) => e.kind === "delivery.deferred").length, 1);
  assert.equal(w.view().delivery?.stage, "conflict");
  assert.equal(git(w.tree.path, "rev-parse", "MERGE_HEAD"), base);
});

test("an unread coordinator notice does not block automatic delivery or survive closure", async (t) => {
  const w = await fixture(t);
  enableAuto(w);
  append(w.dir, "demo", {
    kind: "message", origin: "agent", thread: w.thread, from: "coord", notice: true, text: "参考",
  });
  assert.equal(w.view().notices?.length, 1);
  w.run();
  w.run();
  assert.equal(w.view().state, "done");
  assert.equal(w.view().notices, undefined);
  assert.equal(w.events().some((e) => e.kind === "delivery.gate"), false);
});

for (const [gate, expected] of [
  ["direct", /直接外部/],
  ["conflict", /衝突/],
  ["protected", /保護パス/],
  ["ui", /画面の画像が保存されていません/],
  ["rejected", /プロトコル拒否/],
  ["mail", /未配達/],
  ["verify", /verify/],
  ["empty", /コミット/],
] as const) {
  test("auto delivery blocks " + gate + " without publishing or touching the index", async (t) => {
    const w = await fixture(t);
    const policy = enableAuto(w);
    if (gate === "direct")
      append(w.dir, "demo", {
        kind: "post",
        thread: w.thread,
        origin: "agent",
        tainted: true,
        taintSource: "direct",
      });
    if (gate === "conflict") w.advance("out.txt");
    if (gate === "protected" || gate === "ui") {
      const path = gate === "ui" ? "page.tsx" : ".github/CODEOWNERS";
      if (gate === "protected") mkdirSync(join(w.tree.path, ".github"));
      writeFileSync(join(w.tree.path, path), "changed");
      const record = readRecord(w.dir, w.casmId);
      snapshot(record, w.env);
      saveRecord(w.dir, record);
    }
    if (gate === "rejected")
      append(w.dir, "demo", { kind: "protocol.rejected", origin: "agent", thread: w.thread });
    if (gate === "mail")
      append(w.dir, "demo", { kind: "message", origin: "human", thread: w.thread, text: "wait" });
    if (gate === "verify") setVerify(w.dir, "demo", { command: ["false"] });
    if (gate === "empty") {
      const r = readRecord(w.dir, w.casmId);
      r.worktree!.head = r.worktree!.base;
      git(r.worktree!.path, "reset", "--hard", r.worktree!.base);
      saveRecord(w.dir, r);
    }
    w.run();
    w.run();
    assert.equal(w.events().filter((e) => e.kind === "delivery.gate").length, 1);
    assert.equal(decisionsOf(w.events(), [w.view()], policy).counts.delivery, 0);
    append(w.dir, "demo", {
      kind: "thread.reviewed",
      origin: "agent",
      from: "coord",
      thread: w.thread,
      head: w.view().delivery!.head,
      checks: "対象外の理由を確認",
    });
    const automation = deliveryAutomation(w.events(), w.view(), "auto", true, false);
    assert.equal(automation.state, "excluded");
    const reason = automation.reason;
    assert.match(reason, expected);
    if (gate === "mail") assert.match(reason, /未配達.*本人.*「wait」/);
    const queue = decisionsOf(w.events(), [w.view()], policy);
    if (["direct", "protected", "conflict", "rejected", "ui", "empty"].includes(gate))
      assert.equal(queue.items[0]?.reason, reason);
    else assert.equal(queue.counts.total, 0);
    assert.equal(w.remote(), "");
    assert.equal(git(w.tree.path, "ls-files", "-u"), "");
    assert.equal(existsSync(join(w.bare, "calls")), false);
  });
}

test("an unreadable verify in project.json stops automatic delivery and says so", async (t) => {
  const w = await fixture(t);
  enableAuto(w);
  // setVerify refuses it; only a hand edit of project.json leaves a check the hub cannot read.
  const file = join(projectPath(w.dir, "demo"), "project.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...raw, verify: { command: [] } }, null, 2) + "\n");
  w.run();
  w.run();
  const gates = w.events().filter((e) => e.kind === "delivery.gate");
  assert.equal(gates.length, 1);
  assert.equal(gates[0]!.reason, VERIFY_CONFIG_INVALID);
  assert.equal(w.events().some((e) => e.kind === "delivery.approved"), false);
  const policy = decisionPolicy(readConfig(w.dir, "demo"), w.events());
  const queue = decisionsOf(w.events(), [w.view()], policy);
  assert.equal(queue.counts.stop, 1);
  assert.equal(queue.items[0]?.reason, VERIFY_CONFIG_INVALID);
  assert.equal(w.remote(), "");
});

test("inherited input and verified UI evidence can be automatically delivered", async (t) => {
  const w = await fixture(t);
  const policy = enableAuto(w);
  const record = readRecord(w.dir, w.casmId);
  const shot = "screen.png";
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAfgAAAAASUVORK5CYII=",
    "base64",
  );
  writeFileSync(join(w.tree.path, shot), image);
  writeFileSync(join(w.tree.path, "page.html"), "<title>hello</title>");
  snapshot(record, w.env);
  saveRecord(w.dir, record);
  const put = putFromBranch(w.dir, record, shot, shot, true);
  assert.ok(typeof put !== "string");
  append(w.dir, "demo", put);
  append(w.dir, "demo", {
    kind: "post",
    origin: "agent",
    thread: w.thread,
    tainted: true,
    taintSource: "inherited",
  });
  const config = setVerify(w.dir, "demo", { command: [process.execPath, "-e", "process.exit(0)"] });
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 5000);
  w.run();
  assert.equal(w.view().state, "done");
  assert.equal(decisionsOf(w.events(), [w.view()], policy).counts.total, 0);
});

test("a pending card, unfinished process or locked key prevents automatic publication", async (t) => {
  const w = await fixture(t);
  const policy = enableAuto(w);
  const rec = readRecord(w.dir, w.casmId);
  const ask = append(w.dir, "demo", {
    kind: "ask",
    origin: "agent",
    thread: w.thread,
    question: "確認",
    options: [{ label: "承認", consequence: "続行" }],
  });
  w.run();
  assert.equal(decisionsOf(w.events(), [w.view()], policy).items[0]?.kind, "ask");
  append(w.dir, "demo", {
    kind: "card.answered",
    origin: "human",
    thread: w.thread,
    card: "c-" + ask.seq,
    option: 1,
    label: "承認",
  });
  append(w.dir, "demo", {
    kind: "delivered",
    origin: "hub",
    thread: w.thread,
    seqs: [w.events().at(-1)!.seq],
  });
  saveRecord(w.dir, { ...rec, status: "running" });
  w.run();
  assert.equal(w.remote(), "");
  saveRecord(w.dir, rec);
  const queue = decisionsOf(w.events(), [w.view()], policy, {
    operations: [w.thread],
    command: "keys ssh unlock",
  });
  assert.equal(queue.items[0]?.kind, "stop");
  resumeDeliveries(w.dir, "demo", [w.view()], w.env, {
    blocked: () => true,
    wait: () => assert.fail(),
  });
  assert.equal(w.events().filter((e) => e.kind === "delivery.approved").length, 0);
});

test("an unsigned config edit cannot authorize a delivery", async (t) => {
  const w = await fixture(t);
  const config = readConfig(w.dir, "demo");
  writeFileSync(
    join(w.dir, "projects", "demo", "project.json"),
    JSON.stringify({ ...config, delivery: { mode: "auto" } }),
  );
  w.run();
  assert.equal(w.remote(), "");
  assert.match(String(w.events().findLast((e) => e.kind === "delivery.gate")?.reason), /設定承認/);
});

test("the policy CLI requires the person's terminal to change settings", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { main } = await import("../src/cli.ts");
  t.mock.method(process.stdout, "write", () => true);
  t.mock.method(process.stderr, "write", () => true);
  const saved = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = dirname(box.dir);
  try {
    assert.equal(await main(["project", "policy", "demo"]), 0);
    assert.equal(await main(["project", "policy", "demo", "--delivery", "auto"]), 13);
    assert.equal(await main(["project", "policy", "demo", "--route", "direct"]), 13);
    assert.equal(await main(["project", "policy", "demo", "--turns", "3"]), 13);
    assert.equal(readEvents(box.dir, "demo").length, 0);
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
  }
});

test("policy --turns changes only the wake limit, records it and refuses bad values", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { main } = await import("../src/cli.ts");
  const out = t.mock.method(process.stdout, "write", () => true);
  t.mock.method(process.stderr, "write", () => true);
  const file = join(box.dir, "projects", "demo", "project.json");
  const raw = () => JSON.parse(readFileSync(file, "utf8"));
  const changes = () => readEvents(box.dir, "demo").filter((e) => e.kind === "policy.changed");
  const run = (...args: string[]) => main(["project", "policy", "demo", ...args]);
  // The suite may itself run inside an agent session or without a terminal.
  const env = { ...process.env };
  const ttys = [process.stdin, process.stderr].map((stream) => ({
    stream,
    own: Object.getOwnPropertyDescriptor(stream, "isTTY"),
  }));
  t.after(() => {
    process.env = env;
    for (const { stream, own } of ttys)
      if (own) Object.defineProperty(stream, "isTTY", own);
      else Reflect.deleteProperty(stream, "isTTY");
  });
  process.env = { PATH: env.PATH, XDG_STATE_HOME: dirname(box.dir) };
  for (const { stream } of ttys)
    Object.defineProperty(stream, "isTTY", { configurable: true, value: true });

  const before = raw();
  for (const bad of ["0", "-1", "1.5", "many", "", "9007199254740992"])
    assert.equal(await run("--turns", bad), 2, bad);
  assert.deepEqual(raw(), before);
  assert.equal(changes().length, 0);

  assert.equal(await run("--turns", "25"), 0);
  const policy = {
    spawnPolicy: "auto",
    autonomousSpawnLimit: 12,
    delivery: { mode: "manual" },
    coordinatorTurns: 25,
  };
  assert.deepEqual(raw(), {
    ...before,
    autonomy: { coordinatorTurns: 25, threadSendsPerDay: 20 },
    policyRevision: 1,
  });
  assert.equal(changes().length, 1);
  const { origin, assurance, policyRevision, policy: recorded } = changes()[0]!;
  assert.deepEqual(
    { origin, assurance, policyRevision, recorded },
    { origin: "human", assurance: "tty", policyRevision: 1, recorded: policy },
  );
  assert.deepEqual(JSON.parse(String(out.mock.calls.at(-1)!.arguments[0])), policy);

  // A value edited by hand before this option existed stays readable and is left alone.
  const autonomy = { coordinatorTurns: 0, threadSendsPerDay: 7 };
  writeFileSync(file, JSON.stringify({ ...raw(), autonomy }));
  assert.equal(policyOf(readConfig(box.dir, "demo")).coordinatorTurns, 0);
  assert.equal(await run("--limit", "3"), 0);
  assert.deepEqual(raw().autonomy, autonomy);

  process.env.CASM_SELF = "agent-session";
  assert.equal(await run("--turns", "30"), 13);
  assert.deepEqual(raw().autonomy, autonomy);
  assert.equal(changes().length, 2);
});

for (const outcome of ["pass", "fail", "changed"]) {
  test("direct external reads require approval for the exact host check: " + outcome, async (t) => {
    const w = await fixture(t);
    enableAuto(w);
    append(w.dir, "demo", {
      kind: "post",
      thread: w.thread,
      origin: "agent",
      tainted: true,
      taintSource: "direct",
    });
    const command = ["node", "-e", outcome === "fail" ? "process.exit(1)" : "process.exit(0)"];
    const config = setVerify(w.dir, "demo", { command });
    startVerifies(w.dir, w.env, "demo", config, [w.view()]);
    assert.equal(verifyOf(w.events(), w.thread)?.state, "skipped");
    w.run();
    assert.equal(
      w.events().some((e) => e.kind === "delivery.approved" || e.kind === "verify.started"),
      false,
    );
    const plan = w.plan();
    assert.deepEqual(plan.hostVerify, command);
    w.approve(plan.id);
    if (outcome === "changed") setVerify(w.dir, "demo", { command: ["node", "--version"] });
    w.run();
    assert.equal(w.remote(), "");
    if (outcome === "changed") {
      assert.equal(
        w.events().some((e) => e.kind === "verify.started"),
        false,
      );
      assert.equal(w.view().delivery?.stage, "review");
      return;
    }
    await until(
      () => verifyOf(w.events(), w.thread)?.state === (outcome === "pass" ? "passed" : "failed"),
      10000,
    );
    w.run();
    if (outcome === "pass") assert.equal(w.view().state, "done");
    else {
      assert.equal(w.view().delivery?.stage, "review");
      assert.equal(w.remote(), "");
    }
  });
}

test("an undelivered message during automatic checks returns to review and rerouting unblocks the same head", async (t) => {
  const w = await fixture(t);
  enableAuto(w);
  w.run({ WAIT_CHECKS: "1" });
  assert.equal(w.view().delivery?.stage, "checks");
  const message = append(w.dir, "demo", {
    thread: w.thread,
    origin: "agent",
    from: "coord",
    kind: "message",
    text: "followup",
  });
  w.run();
  assert.equal(w.view().delivery?.stage, "review");
  assert.match(w.view().delivery!.reason!, /未配達/);
  const { controlQueue } = await import("../src/project/reroute.ts");
  controlQueue(
    w.dir,
    "demo",
    w.thread,
    { action: "reroute", seqs: [message.seq] },
    { assurance: "tty" },
  );
  assert.equal(w.view().delivery?.reason, null);
  assert.equal(w.view().delivery?.head, w.tree.head);
  w.run();
  assert.equal(w.view().state, "done");
});

test("worker hold excludes its own reviewed delivery from auto and tells the coordinator", async (t) => {
  const { deliverySummary } = await import("../src/project/coordinator.ts");
  const w = await fixture(t, '@casm {"kind":"hold.request","reason":"配色を確認"}\n');
  const policy = enableAuto(w);
  const held = w.events().find((e) => e.kind === "delivery.hold")!;
  assert.equal(held.origin, "agent");
  assert.equal(held.from, w.thread);
  assert.equal(held.thread, w.thread);
  assert.equal(held.casmId, w.casmId);
  assert.equal(w.view().deliveryHold?.from, w.thread);
  assert.match(deliverySummary(w.dir, "demo"), /スレッドからの申請.*配色を確認/);
  w.run();
  append(w.dir, "demo", {
    kind: "thread.reviewed",
    thread: w.thread,
    origin: "agent",
    from: "coord",
    head: readRecord(w.dir, w.casmId).worktree!.head,
    checks: "確認済み",
  });
  w.run();
  assert.equal(
    w.events().some((e) => e.kind === "delivery.approved"),
    false,
  );
  const decision = decisionsOf(w.events(), [w.view()], policy).items.find(
    (i) => i.kind === "delivery",
  );
  assert.match(decision?.reason ?? "", /スレッドからの申請.*配色を確認/);
});

test("worker hold preserves a pending release and cannot block auto after release", async (t) => {
  const { ingestLive } = await import("../src/project/ingest.ts");
  const { recordHold } = await import("../src/project/hold.ts");
  const w = await fixture(t);
  enableAuto(w);
  const held = recordHold(w.dir, "demo", w.thread, true, "本人の指定", { assurance: "tty" });
  const signed = { seq: held.seq, projectId: readConfig(w.dir, "demo").projectId! };
  const request = () => {
    const record = readRecord(w.dir, w.casmId);
    const line = '@casm {"kind":"hold.request","reason":"上書き"}';
    assert.ok(ingestLive(w.dir, record, line, false, { bytes: 0, lines: 0 }, new Map()));
    assert.equal(w.events().at(-1)?.kind, "delivery.hold.refused");
  };
  request();
  assert.equal(w.view().deliveryHold?.seq, held.seq);
  assert.equal(w.view().deliveryHold?.reason, "本人の指定");
  recordHold(w.dir, "demo", w.thread, false, undefined, { assurance: "passkey" }, signed);
  request();
  assert.equal(w.view().deliveryHold, null);
  w.run();
  assert.equal(w.view().state, "done");
});

test("worker hold rejects explicit targets, impersonation and release without changing the hold", async (t) => {
  const { ingestLive } = await import("../src/project/ingest.ts");
  const w = await fixture(t, '@casm {"kind":"hold.request","reason":"画像"}\n');
  const held = w.view().deliveryHold;
  assert.ok(held);
  const record = readRecord(w.dir, w.casmId);
  const other = "t-12345678";
  append(w.dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: other,
    awaitingBase: true,
  });
  for (const extra of [
    { thread: other },
    { thread: w.thread },
    { from: "coord" },
    { hold: false },
    { off: true },
    { kind: "delivery.hold", hold: false },
  ]) {
    const line = "@casm " + JSON.stringify({ kind: "hold.request", reason: "再確認", ...extra });
    assert.ok(ingestLive(w.dir, record, line, false, { bytes: 0, lines: 0 }, new Map()));
    assert.equal(w.events().at(-1)?.kind, "protocol.rejected");
    assert.deepEqual(w.view().deliveryHold, held);
  }
  assert.equal(w.events().filter((e) => e.kind === "delivery.hold").length, 1);
});

test("worker hold requires a reason and thread.hold remains coordinator-only", async () => {
  const { check } = await import("../src/project/protocol.ts");
  const self = { kind: "hold.request", reason: "画像" };
  assert.deepEqual(check(self, "thread"), self);
  for (const extra of [{ thread: "t-12345678" }, { hold: false }, { off: true }, { from: "coord" }])
    assert.equal(typeof check({ ...self, ...extra }, "thread"), "string");
  assert.equal(typeof check(self, "coordinator"), "string");
  for (const reason of [undefined, "", "  ", "a\nb", "a".repeat(501)])
    assert.equal(typeof check({ ...self, reason }, "thread"), "string");
  const request = { kind: "thread.hold", thread: "t-12345678", reason: "画像を確認" };
  assert.deepEqual(check(request, "coordinator"), request);
  assert.equal(typeof check(request, "thread"), "string");
  assert.equal(typeof check({ ...request, hold: false }, "coordinator"), "string");
  assert.equal(typeof check({ ...request, off: true }, "coordinator"), "string");
  const create = {
    kind: "thread.new",
    work: "impl",
    agent: "codex",
    title: "件",
    brief: "作業",
    hold: true,
  };
  assert.deepEqual(check(create, "coordinator"), create);
  assert.equal(typeof check(create, "thread"), "string");
});

function coordinatorInput(w: Awaited<ReturnType<typeof fixture>>) {
  const handle = parentRecord(w.dir, null);
  const coord = requireRecord(w.dir, handle);
  coord.project = { name: "demo", thread: "coord", role: "coordinator" };
  coord.cwd = w.repo;
  saveRecord(w.dir, coord);
  append(w.dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: "coord",
    role: "coordinator",
    handle,
    casmId: coord.casmId,
  });
  return (proto: object) => {
    const line = "@casm " + JSON.stringify(proto);
    assert.ok(ingestLive(w.dir, coord, line, false, { bytes: 0, lines: 0 }, new Map()));
    return w.events().at(-1)!;
  };
}

test("hold preserves the worker head before review through sweeps, preview and signed delivery", async (t) => {
  const w = await fixture(t);
  const { recordHold } = await import("../src/project/hold.ts");
  enableAuto(w);
  recordHold(w.dir, "demo", w.thread, true, "画像を確認", { assurance: "tty" });
  const config = readConfig(w.dir, "demo");
  setPolicy(
    w.dir,
    "demo",
    { ...policyOf(config), delivery: { mode: "manual" } },
    { assurance: "tty" },
    { ...config, policyRevision: config.policyRevision ?? 0 },
  );
  assert.ok(w.view().deliveryHold);
  const policy = enableAuto(w);
  w.advance("new-base");
  w.run();
  const head = readRecord(w.dir, w.casmId).worktree!.head;
  assert.equal(head, w.tree.head);
  assert.equal(w.plan().head, head);
  w.advance("later-base");
  append(w.dir, "demo", {
    kind: "delivery.prepare",
    origin: "hub",
    thread: w.thread,
    waiting: true,
  });
  w.run();
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), head);
  assert.ok(!w.events().some((e) => e.stage === "updating"));
  assert.equal(w.view().deliveryHold?.reason, "画像を確認");
  const receipt = coordinatorInput(w)({
    kind: "thread.reviewed",
    thread: w.thread,
    head,
    checks: "確認済み",
  });
  assert.equal(receipt.kind, "thread.reviewed", JSON.stringify(receipt));
  w.run();
  assert.equal(w.events().some((e) => e.kind === "delivery.approved"), false);
  assert.equal(decisionsOf(w.events(), [w.view()], policy).counts.delivery, 1);
  const plan = w.plan();
  assert.equal(plan.head, head);
  w.approve(plan.id);
  w.run();
  assert.equal(w.view().state, "done");
});

test("only the coordinator can request one sync of a blocked local worker", async (t) => {
  const w = await fixture(t, '@casm {"kind":"hold.request","reason":"確認"}\n');
  enableAuto(w);
  const { check } = await import("../src/project/protocol.ts");
  const proto = { kind: "thread.sync", thread: w.thread };
  assert.equal(typeof check(proto, "thread"), "string");
  const send = coordinatorInput(w);
  const request = () => send(proto);
  assert.equal(request().kind, "protocol.rejected");
  append(w.dir, "demo", {
    kind: "state",
    thread: w.thread,
    origin: "agent",
    turn: w.view().turns,
    casmId: w.casmId,
    state: "blocked",
    waitFor: "hub",
  });
  const base = w.advance("needed");
  w.run();
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), w.tree.head);
  const accepted = request();
  assert.equal(accepted.kind, "thread.sync", JSON.stringify(accepted));
  w.run();
  assert.equal(git(w.tree.path, "rev-parse", "HEAD^2"), base);
  assert.ok(w.view().deliveryHold);
  assert.ok(w.view().undelivered.some((e) => e.kind === "message"));
  const config = setVerify(w.dir, "demo", { command: ["node", "-v"] });
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  assert.equal(verifyOf(w.events(), w.thread), null);
  w.advance("later");
  w.run();
  assert.equal(w.events().filter((e) => e.stage === "updating").length, 1);
  assert.equal(w.remote(), "");
});

test("identical failures of distinct sync requests each wake the blocked worker once", async (t) => {
  const w = await fixture(t);
  const send = coordinatorInput(w);
  append(w.dir, "demo", {
    kind: "state",
    thread: w.thread,
    origin: "agent",
    turn: w.view().turns,
    casmId: w.casmId,
    state: "blocked",
    waitFor: "hub",
  });
  writeFileSync(join(w.tree.path, "dirty.txt"), "local changes");
  for (let attempt = 0; attempt < 2; attempt++) {
    const request = send({ kind: "thread.sync", thread: w.thread });
    assert.equal(request.kind, "thread.sync");
    w.run();
    const stopped = w.events().findLast((e) => e.stage === "stopped");
    assert.equal(stopped?.syncRequest, request.seq);
    assert.match(String(stopped?.reason), /worktree/);
    const messages = w.view().undelivered.filter((e) => e.kind === "message");
    assert.equal(messages.length, 1);
    append(w.dir, "demo", {
      kind: "delivered",
      origin: "hub",
      thread: w.thread,
      seqs: [messages[0]!.seq],
    });
    w.run();
    assert.equal(w.events().filter((e) => e.stage === "stopped").length, attempt + 1);
  }
});

test("a sync request expires when a later worker turn stops on the same head", async (t) => {
  const w = await fixture(t);
  const send = coordinatorInput(w);
  const turn = w.view().turns;
  const stop = (turn: number) =>
    append(w.dir, "demo", {
      kind: "state",
      origin: "agent",
      thread: w.thread,
      casmId: w.casmId,
      turn,
      state: "blocked",
      waitFor: "coordinator",
    });
  stop(turn);
  assert.equal(send({ kind: "thread.sync", thread: w.thread }).kind, "thread.sync");
  stop(turn + 1);
  append(w.dir, "demo", {
    kind: "turn.finished",
    origin: "hub",
    thread: w.thread,
    casmId: w.casmId,
    turn: turn + 1,
    status: "done",
  });
  assert.equal(w.view().state, "blocked");
  w.advance("newer");
  w.run();
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), w.tree.head);
  assert.ok(!w.events().some((e) => e.stage === "updating"));
});

test("hold survives separate hub processes and release resumes automatic delivery", async (t) => {
  const w = await fixture(t);
  const { recordHold } = await import("../src/project/hold.ts");
  enableAuto(w);
  const held = recordHold(w.dir, "demo", w.thread, true, "画像を確認", { assurance: "tty" });
  const sweep = async () => {
    const result = await cli(w.env, ["hub", "run", "--project", "demo", "--once"]);
    assert.equal(result.code, 0, result.stderr);
    await settle(w.dir);
  };
  await sweep();
  await sweep();
  assert.equal(w.view().deliveryHold?.seq, held.seq);
  assert.equal(w.events().some((e) => e.kind === "delivery.approved"), false);
  assert.equal(git(w.repo, "--git-dir=" + w.bare, "rev-parse", "trunk"), w.initial);
  recordHold(w.dir, "demo", w.thread, false, undefined, { assurance: "tty" });
  await sweep();
  assert.equal(w.view().state, "done");
});

test("a human hold needs the terminal or a signed passkey in both directions", async (t) => {
  const w = await fixture(t);
  const { recordHold } = await import("../src/project/hold.ts");
  enableAuto(w);
  const count = () => w.events().filter((e) => e.kind === "delivery.hold").length;
  // A tailnet login alone, or a passkey without the challenge's bound values, cannot set it.
  for (const proof of [
    { assurance: "tailnet" as const, by: "owner" },
    { assurance: "passkey" as const, by: "owner" },
  ])
    assert.throws(() => recordHold(w.dir, "demo", w.thread, true, "画像", proof), /passkey/);
  assert.throws(
    () =>
      recordHold(
        w.dir,
        "demo",
        w.thread,
        true,
        "画像",
        { assurance: "passkey" },
        {
          projectId: "another",
        },
      ),
    /指定が変わりました/,
  );
  assert.equal(count(), 0);
  const { projectId } = readConfig(w.dir, "demo");
  const signed = recordHold(
    w.dir,
    "demo",
    w.thread,
    true,
    "画像",
    { assurance: "passkey" },
    {
      projectId,
    },
  );
  assert.equal(signed.assurance, "passkey");
  assert.equal(w.view().deliveryHold?.seq, signed.seq);
  assert.throws(
    () => recordHold(w.dir, "demo", w.thread, false, undefined, { assurance: "tailnet" }),
    /passkey/,
  );
  // The terminal (`casm thread hold`) passes a tty proof and needs no passkey either way.
  recordHold(w.dir, "demo", w.thread, false, undefined, { assurance: "tty" });
  const tty = recordHold(w.dir, "demo", w.thread, true, "端末", { assurance: "tty" });
  assert.equal(w.view().deliveryHold?.seq, tty.seq);
  assert.equal(count(), 3);
});

test("hold revokes pending automatic approval until released", async (t) => {
  const w = await fixture(t);
  enableAuto(w);
  append(w.dir, "demo", {
    kind: "thread.reviewed",
    thread: w.thread,
    origin: "agent",
    from: "coord",
    head: w.tree.head,
    checks: "ok",
  });
  w.run({ WAIT_CHECKS: "1" });
  assert.equal(w.view().delivery?.stage, "checks");
  assert.equal(
    w.events().some((e) => e.kind === "delivery.publishing"),
    false,
  );
  const { recordHold } = await import("../src/project/hold.ts");
  recordHold(w.dir, "demo", w.thread, true, "確認", { assurance: "tty" });
  w.run();
  assert.equal(w.view().delivery?.stage, "review");
  assert.equal(w.view().delivery?.review?.head, w.tree.head);
  assert.equal(git(w.repo, "--git-dir=" + w.bare, "rev-parse", "trunk"), w.initial);
  recordHold(w.dir, "demo", w.thread, false, undefined, { assurance: "tty" });
  w.run();
  assert.equal(w.view().state, "done");
  const events = w.events();
  const approval = events.findLast((e) => e.kind === "delivery.approved")!;
  const publishing = events.find((e) => e.kind === "delivery.publishing")!;
  const merged = events.find((e) => e.kind === "delivery.progress" && e.stage === "merged")!;
  assert.equal(publishing.thread, w.thread);
  assert.equal(publishing.approval, approval.seq);
  assert.ok(approval.seq < publishing.seq && publishing.seq < merged.seq);
});

test("hold refuses an old live hub at creation and for existing threads", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { registerRuntime } = await import("../src/project/runtime.ts");
  const { recordHold } = await import("../src/project/hold.ts");
  const thread = "t-12345678";
  append(box.dir, "demo", { kind: "thread.created", origin: "human", thread });
  const stop = registerRuntime(box.dir, "hub", {});
  try {
    const path = join(box.dir, "runtime", "hub.json");
    const runtime = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(runtime.deliveryHold, true);
    delete runtime.deliveryHold;
    writeFileSync(path, JSON.stringify(runtime));
    assert.throws(
      () => recordHold(box.dir, "demo", thread, true, undefined, { assurance: "tty" }),
      /再起動/,
    );
    await assert.rejects(
      newThread(box.dir, box.env, {
        project: "demo",
        agent: "codex",
        brief: "作業",
        origin: "human",
        hold: true,
        mode: "read-only",
      }),
      /再起動/,
    );
    assert.equal(readEvents(box.dir, "demo").at(-1)?.thread, thread);
  } finally {
    stop();
  }
  recordHold(box.dir, "demo", thread, true, undefined, { assurance: "tty" });
  assert.equal(readEvents(box.dir, "demo").at(-1)?.hold, true);
});

test("hold blocks direct delivery after a human-approved head changes", async (t) => {
  const w = await fixture(t);
  const { recordHold } = await import("../src/project/hold.ts");
  const config = readConfig(w.dir, "demo");
  setPolicy(
    w.dir,
    "demo",
    { ...policyOf(config), delivery: { mode: "auto", route: "direct" } },
    { assurance: "tty" },
    { ...config, policyRevision: config.policyRevision ?? 0 },
  );
  recordHold(w.dir, "demo", w.thread, true, undefined, { assurance: "tty" });
  w.run();
  w.approve(w.plan().id);
  const record = readRecord(w.dir, w.casmId);
  writeFileSync(join(w.tree.path, "change.txt"), "changed");
  snapshot(record, w.env);
  saveRecord(w.dir, record);
  assert.notEqual(record.worktree!.head, w.tree.head);
  w.run();
  w.run();
  assert.equal(w.view().delivery?.stage, "review");
  assert.ok(w.view().deliveryHold);
  assert.equal(git(w.repo, "--git-dir=" + w.bare, "rev-parse", "trunk"), w.initial);
  assert.equal(w.events().filter((e) => e.kind === "delivery.approved").length, 1);
});
