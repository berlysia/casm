import { eventBody, wakeBody } from "../src/project/body.ts";
import { read } from "../src/project/protocol.ts";
import { threadListText, threadHint } from "../src/project/render.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { acquireKeyedLock, findRecord, processStart, saveRecord } from "../src/state.ts";
import { pickForCaller } from "../src/project/follow.ts";
import { newDecisions, pick } from "../src/project/web/notify.ts";
import { deriveAll, decisionsOf } from "../src/project/derive.ts";
import { diagnoseProject, projectDiagnostics } from "../src/project/diagnostics.ts";
import { deliverySummary } from "../src/project/coordinator.ts";
import { sweep } from "../src/project/hub.ts";
import { inboxJson, inboxText } from "../src/project/render.ts";
import { hubRuntime, registerRuntime, setHubSsh } from "../src/project/runtime.ts";
import {
  append,
  appendEvents,
  archiveProject,
  initProject,
  policyOf,
  setPolicy,
  readConfig,
  readEvents,
} from "../src/project/store.ts";
import type { Event, NewEvent } from "../src/project/store.ts";
import { allThreads } from "../src/project/thread.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import type {
  DiagnosticBlock,
  DiagnosticsResponse,
  ThreadDiagnostic,
} from "../src/project/web/types.ts";
import { parentRecord } from "./helpers.ts";
import { hubOnce, projectBox, webJson } from "./project-helpers.ts";

const T = "t-0123abcd";
const DEP = "t-0123abce";
const hub: DiagnosticsResponse["hub"] = {
  ssh: null,
  running: true,
  maxConcurrent: 1,
  activeCount: 0,
  activeWorkers: [],
};

function fixture(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const config = readConfig(box.dir, "demo");
  const record = findRecord(box.dir, parentRecord(box.dir, null))!;
  const events: Event[] = [];
  function add(kind: string, fields: Partial<NewEvent> = {}) {
    const seq = events.length + 1;
    const event = {
      v: 1,
      seq,
      at: new Date(seq * 1000).toISOString(),
      thread: "coord",
      origin: "hub" as const,
      ...fields,
      kind,
    };
    events.push(event);
    return event;
  }
  const create = (thread = "coord", fields: Partial<NewEvent> = {}) =>
    add("thread.created", { thread, casmId: record.casmId, title: thread, ...fields });
  const diagnose = (over: Partial<typeof hub> = {}) =>
    diagnoseProject(
      config,
      events,
      deriveAll(events, (id) => (id === record.casmId ? record : null)),
      { ...hub, ...over },
    );
  return { config, record, add, create, diagnose, events };
}
function block(
  diagnostic: ThreadDiagnostic,
  kind: DiagnosticBlock["kind"],
  action: DiagnosticBlock["action"],
  needsHuman: boolean,
) {
  const b = diagnostic.block;
  assert.ok(b);
  assert.deepEqual([b.kind, b.action, b.needsHuman], [kind, action, needsHuman]);
  assert.match(b.summary, /^[^\n]+$/);
  assert.match(b.resolution, /[ぁ-ん]/);
  return b;
}
const options = [
  { label: "はい", consequence: "進める" },
  { label: "いいえ", consequence: "戻る" },
];

test("project availability takes priority, followed by failure and busy sessions", (t) => {
  const { config, record, add, create, diagnose } = fixture(t);
  block(diagnose().coordinator, "coord_unstarted", "send_to_resume", true);
  add("report");
  block(diagnose().coordinator, "coord_unstarted", "send_to_resume", true);
  add("message", { origin: "agent", vouched: true });
  block(diagnose().coordinator, "ready_soon", "wait", false);
  create();
  create(T);
  record.status = "running";
  add("compact.started", { casmId: record.casmId });
  block(diagnose().coordinator, "working", "interrupt_coord", false);
  block(diagnose().threads[T]!, "working", "wait", false);
  record.status = "done";
  assert.equal(diagnose().coordinator.compacting, true);
  block(diagnose().coordinator, "compacting", "interrupt_coord", false);
  add("coordinator.failed", { reason: "session lost" });
  add("thread.failed", { thread: T, reason: "worker lost" });
  block(diagnose().coordinator, "ready_soon", "wait", false);
  add("coordinator.renewed", { casmId: record.casmId, reason: "failed" });
  add("coordinator.failed", { reason: "session lost" });
  const failed = block(diagnose().coordinator, "failed", "renew_coord", true);
  assert.ok(failed.action === "renew_coord");
  assert.deepEqual([failed.command, failed.error], ["casm coordinator renew demo", "session lost"]);
  const worker = block(diagnose().threads[T]!, "failed", "close_or_redo", true);
  assert.ok(worker.action === "close_or_redo");
  assert.equal(worker.error, "worker lost");
  config.archivedAt = "2026-01-01";
  block(diagnose().coordinator, "project_archived", "unarchive_project", true);
  const stopped = block(diagnose({ running: false }).coordinator, "hub_stopped", "start_hub", true);
  assert.ok(stopped.action === "start_hub");
  assert.equal(stopped.command, "casm hub run");
});

test("an unanswered dependency card and review state explain when a waiting thread starts", (t) => {
  const { add, create, diagnose, record } = fixture(t);
  create(DEP);
  create(T, { after: [DEP], casmId: "not-started" });
  const ask = add("ask", { thread: DEP, origin: "agent", question: "進めますか", options });
  const card = block(diagnose().threads[DEP]!, "blocked_card", "answer_card", true);
  assert.ok(card.kind === "blocked_card");
  assert.equal(card.cardId, `c-${ask.seq}`);
  const waiting = block(diagnose().threads[T]!, "waiting_after", "open_dependency", false);
  assert.ok(waiting.kind === "waiting_after");
  assert.deepEqual(waiting.dependencies, [{ thread: DEP, title: DEP, state: "blocked" }]);
  assert.ok(waiting.resolution.includes(DEP));
  add("card.answered", { card: card.cardId, option: 1, label: "はい" });
  add("state", { thread: DEP, state: "review_ready", turn: 1, casmId: record.casmId });
  add("turn.finished", { thread: DEP, status: "done", turn: 1, casmId: record.casmId });
  add("verify.started", { about: DEP, commit: "abc" });
  block(diagnose().threads[DEP]!, "verify_running", "wait", false);
  assert.equal(diagnose().threads[DEP]!.verifyState, "running");
  block(diagnose().threads[T]!, "ready_soon", "wait", false);
  block(diagnose({ activeCount: 1 }).threads[T]!, "concurrency_full", "wait", false);
});

test("pending input names the oldest sender, time and current wait without changing the gate", (t) => {
  const { add, create, diagnose, events, record } = fixture(t);
  create(T);
  const first = add("message", {
    thread: T,
    origin: "agent",
    from: "coord",
    text: "並行作業の連絡です。\n  " + "枝".repeat(50),
  });
  add("message", { thread: T, origin: "human", text: "次の依頼" });
  const blocked = diagnose({ activeCount: 1 }).threads[T]!.display!;
  assert.equal(blocked.state, "resume_pending");
  assert.match(
    blocked.summary!,
    /\d+:\d+:\d+ から.*調整役.*並行作業の連絡です。 枝+….*ほか1件.*同時実行/,
  );
  assert.doesNotMatch(blocked.summary!, /次の依頼|\n/);
  add("delivered", { thread: T, seqs: [first.seq] });
  const ready = diagnose().threads[T]!.display!;
  assert.match(ready.summary!, /本人.*次の依頼.*次の巡回/);
  assert.doesNotMatch(ready.summary!, /並行作業|同時実行/);
  const view = deriveAll(events, () => record).find((v) => v.thread === T)!;
  assert.match(threadHint(view, "demo"), /本人.*次の依頼/);
});

test("autonomous wake limits respect pending human input and completion reports", (t) => {
  const { config, add, create, diagnose } = fixture(t);
  config.autonomy.coordinatorTurns = 1;
  create();
  create(T);
  for (const thread of ["coord", T]) {
    const message = add("message", { thread, origin: "agent" });
    add("delivered", { thread, seqs: [message.seq] });
    add("report", { thread, state: "blocked" });
    const diagnostic = () =>
      thread === "coord" ? diagnose().coordinator : diagnose().threads[thread]!;
    block(diagnostic(), "paused", "send_to_resume", true);
    add(thread === "coord" ? "coordinator.paused" : "thread.paused", { thread });
    block(diagnostic(), "paused", "send_to_resume", true);
    add(thread === "coord" ? "report" : "message", { thread, state: "done", origin: "human" });
    block(diagnostic(), "ready_soon", "wait", false);
  }
  assert.equal(diagnose().coordinator.autonomyLimit, 1);
  assert.equal(diagnose().coordinator.autonomousWakes, 1);
});

test("approved delivery holds a wake until a conflict returns the thread to the worker", (t) => {
  const { create, add, diagnose } = fixture(t);
  create(T);
  add("thread.paused", { thread: T });
  add("message", { thread: T, origin: "agent" });
  block(diagnose().threads[T]!, "paused", "send_to_resume", true);
  add("delivery.approved", { thread: T });
  assert.equal(diagnose().threads[T]!.display?.state, "delivering");
  block(diagnose().threads[T]!, "working", "wait", false);
  add("delivery.progress", { thread: T, stage: "conflict" });
  add("message", { thread: T, deliveryConflict: true });
  block(diagnose().threads[T]!, "ready_soon", "wait", false);
  add("delivery.progress", { thread: T, stage: "review" });
  add("verify.started", { about: T, commit: "new-head" });
  block(diagnose().threads[T]!, "verify_running", "wait", false);
});

test("undelivered counts, interrupted turn redelivery and retry reset follow the ledger", (t) => {
  const { record, add, create, diagnose } = fixture(t);
  create();
  const human = add("message", { origin: "human" });
  const proxy = add("message", { origin: "agent", vouched: true });
  add("report");
  const ask = add("ask", { question: "続けますか", options });
  add("card.answered", { card: `c-${ask.seq}`, option: 1 });
  add("verify.finished");
  add("verify.skipped");
  add("thread.refused");
  add("message", { origin: "agent" });
  add("delivered", { casmId: "old", turn: 1, seqs: [human.seq, proxy.seq] });
  add("turn.finished", { casmId: "old", turn: 1, status: "interrupted" });
  add("wake.failed", { reason: "temporary" });
  add("wake.failed", { reason: "try again" });
  create(T);
  const workerInput = add("message", { thread: T, origin: "human" });
  const workerDelivery = add("delivered", {
    thread: T,
    casmId: "old",
    turn: 1,
    seqs: [workerInput.seq],
  });
  const worker = diagnose().threads[T]!;
  assert.deepEqual(worker.deliveredAt, { [workerInput.seq]: workerDelivery.at });
  assert.equal(worker.lastDeliveredAt, workerDelivery.at);
  assert.equal(worker.undelivered.total, 0);
  const before = diagnose().coordinator;
  assert.deepEqual(before.undelivered, {
    total: 8,
    human: 1,
    proxy: 1,
    report: 1,
    cardAnswer: 1,
    verify: 2,
    refused: 1,
    other: 1,
  });
  assert.deepEqual([before.deliveredAt, before.lastDeliveredAt], [{}, null]);
  const retry = block(before, "wake_retrying", "wait", false);
  assert.ok(retry.kind === "wake_retrying");
  assert.deepEqual(
    [before.wakeFailures, before.lastWakeError, retry.error],
    [2, "try again", "try again"],
  );
  const delivery = add("delivered", {
    casmId: record.casmId,
    turn: 1,
    seqs: [human.seq, proxy.seq],
  });
  const after = diagnose().coordinator;
  assert.deepEqual(after.deliveredAt, { [human.seq]: delivery.at, [proxy.seq]: delivery.at });
  assert.equal(after.lastDeliveredAt, delivery.at);
  assert.deepEqual(
    [after.undelivered.total, after.wakeFailures, after.lastWakeError],
    [6, 0, null],
  );
  add("wake.failed", { reason: "again" });
  add("coordinator.renewed", { casmId: record.casmId });
  assert.equal(diagnose().coordinator.wakeFailures, 0);
  block(diagnose().coordinator, "ready_soon", "wait", false);
});

test("requests stay pending through approval until created or refused", (t) => {
  const { add, create, diagnose } = fixture(t);
  create();
  const request = add("thread.requested", { title: "調査", agent: "auto", tainted: true });
  const item = { seq: request.seq, title: "調査", agent: "auto", cardId: null };
  for (const [state, reason] of [
    [{}, "pending_sweep"],
    [{ activeCount: 1 }, "concurrency_full"],
    [{ running: false }, "hub_stopped"],
  ] as const)
    assert.deepEqual(diagnose(state).coordinator.pendingRequests, [{ ...item, reason }]);
  block(diagnose().coordinator, "pending_request", "wait", false);
  block(diagnose({ activeCount: 1 }).coordinator, "pending_request", "wait", false);
  add("message", { origin: "human", text: "進捗は？" });
  const full = diagnose({ activeCount: 1 }).coordinator;
  block(full, "ready_soon", "wait", false);
  assert.deepEqual(full.pendingRequests, [{ ...item, reason: "concurrency_full" }]);
  const ask = add("ask", { about: request.seq, question: "起票しますか", options });
  const cardId = `c-${ask.seq}`;
  assert.deepEqual(diagnose().coordinator.pendingRequests, [
    { ...item, reason: "approval_card", cardId },
  ]);
  add("card.answered", { card: cardId, option: 1 });
  assert.deepEqual(diagnose().coordinator.pendingRequests, [{ ...item, reason: "pending_sweep" }]);
  const refused = add("thread.requested", { title: "取り下げ", agent: "codex" });
  add("thread.refused", { about: refused.seq });
  create(T, { requestSeq: request.seq });
  assert.deepEqual(diagnose().coordinator.pendingRequests, []);
});

test("inbox shows the diagnosed wait until the request starts", (t) => {
  const { create, add, diagnose, events } = fixture(t);
  create();
  const request = add("thread.requested", { title: "比較作業", agent: "codex" });
  const render = () =>
    inboxText("demo", [], events, {}, { diagnostics: diagnose({ activeCount: 1 }) });
  assert.match(render(), /比較作業.*同時実行枠待ち/);
  create(T, { requestSeq: request.seq });
  assert.doesNotMatch(render(), /同時実行枠待ち/);
});

test("coordinator sees pending dispatches without duplicating created requests", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const request = append(box.dir, "demo", {
    kind: "thread.requested",
    thread: "coord",
    origin: "agent",
    agent: "codex",
    title: "調査依頼",
  });
  assert.match(deliverySummary(box.dir, "demo"), /調査依頼.*Hub 起動待ち/);
  append(box.dir, "demo", {
    kind: "thread.created",
    thread: T,
    origin: "hub",
    requestSeq: request.seq,
  });
  assert.doesNotMatch(deliverySummary(box.dir, "demo"), /調査依頼/);
});

test("the Hub sweep applies the diagnosed dependency failure and opens the request's approval card once", async (t) => {
  const box = projectBox();
  const config = readConfig(box.dir, "demo");
  setPolicy(
    box.dir,
    "demo",
    { ...policyOf(config), spawnPolicy: "gate-tainted" },
    { assurance: "tty" },
    { ...config, policyRevision: 0 },
  );
  const release = acquireKeyedLock(box.dir, "casm-hub");
  t.after(() => {
    release();
    box.cleanup();
  });
  appendEvents(box.dir, "demo", () => [
    {
      kind: "thread.created",
      origin: "human",
      thread: DEP,
      casmId: randomUUID(),
      title: "先行作業",
    },
    { kind: "thread.failed", origin: "hub", thread: DEP, reason: "no record" },
    { kind: "thread.created", origin: "human", thread: T, casmId: randomUUID(), after: [DEP] },
    {
      kind: "thread.requested",
      origin: "agent",
      thread: "coord",
      title: "調査",
      brief: "調査",
      agent: "codex",
      tainted: true,
    },
  ]);
  const snapshot = () => projectDiagnostics(box.dir, "demo");
  block(snapshot().threads[T]!, "waiting_after", "open_dependency", false);
  assert.equal(snapshot().coordinator.pendingRequests[0]?.reason, "pending_sweep");
  await sweep(box.dir, box.env, "demo", hubOnce);
  const next = snapshot();
  const failed = block(next.threads[T]!, "failed", "close_or_redo", true);
  assert.ok(failed.kind === "failed");
  assert.equal(failed.error, `dependency failed: ${DEP}`);
  const card = block(next.coordinator, "blocked_card", "answer_card", true);
  assert.ok(card.kind === "blocked_card");
  assert.equal(next.coordinator.pendingRequests[0]?.cardId, card.cardId);
  assert.equal(next.coordinator.pendingRequests[0]?.reason, "approval_card");
  await sweep(box.dir, box.env, "demo", hubOnce);
  assert.equal(readEvents(box.dir, "demo").filter((e) => e.kind === "ask").length, 1);
});

test("HTTP diagnostics count live workers across projects and preserve the inbox response", async (t) => {
  const box = projectBox();
  const release = acquireKeyedLock(box.dir, "casm-hub");
  const finish = registerRuntime(box.dir, "hub", box.env, { maxConcurrent: 1 });
  t.after(() => {
    finish();
    release();
    box.cleanup();
  });
  initProject(box.dir, { name: "other", repo: box.repo });
  const worker = findRecord(box.dir, parentRecord(box.dir, null, "codex"))!;
  Object.assign(worker, {
    status: "running",
    pid: process.pid,
    processStart: processStart(process.pid),
    project: { name: "other", thread: T, role: "thread" },
  });
  saveRecord(box.dir, worker);
  const coord = findRecord(box.dir, parentRecord(box.dir, null))!;
  saveRecord(box.dir, {
    ...coord,
    status: "running",
    pid: process.pid,
    processStart: processStart(process.pid),
    project: { name: "other", thread: "coord", role: "coordinator" },
  });
  append(box.dir, "other", {
    kind: "thread.created",
    origin: "human",
    thread: T,
    title: "別の作業",
    casmId: worker.casmId,
  });
  const stale = findRecord(box.dir, parentRecord(box.dir, null))!;
  Object.assign(stale, {
    status: "running",
    project: worker.project,
    pid: process.pid,
    processStart: "old",
  });
  saveRecord(box.dir, stale);
  assert.equal(hubRuntime(box.dir)?.maxConcurrent, 1);
  append(box.dir, "demo", { kind: "message", origin: "human", thread: "coord", text: "調査して" });
  const server = createServer(
    await createWebHandler(
      box.dir,
      {
        host: "hub.test",
        owner: "owner",
        httpsPort: 443,
        port: 0,
        notify: { ntfy: null },
      },
      { outdir: join(box.root, "web") },
    ),
  );
  const response = (await webJson(server, "/api/p/demo/diagnostics")) as DiagnosticsResponse;
  assert.deepEqual(response, projectDiagnostics(box.dir, "demo"));
  assert.deepEqual(response.hub, {
    ssh: null,
    running: true,
    maxConcurrent: 1,
    activeCount: 1,
    slots: {
      work: { active: 1, limit: 1 },
      human: { active: 0, limit: 0 },
      coordinator: { active: 1, limit: null },
    },
    activeWorkers: [
      {
        slot: "work",
        project: "other",
        thread: T,
        casmId: worker.casmId,
        agent: "codex",
        title: "別の作業",
      },
    ],
  });
  block(response.coordinator, "ready_soon", "wait", false);
  assert.deepEqual(await webJson(server, "/api/p/demo/inbox"), {
    ...JSON.parse(
      JSON.stringify(inboxJson(allThreads(box.dir, "demo"), readEvents(box.dir, "demo"))),
    ),
    coordinator: { agent: "claude", model: null, effort: null },
    hub: { running: true },
  });
  const request = append(box.dir, "demo", {
    kind: "thread.requested",
    origin: "agent",
    thread: "coord",
    title: "SSH",
    agent: "codex",
    brief: "wait",
  });
  const inboxBefore = await webJson(server, "/api/p/demo/inbox");
  const ssh = {
    locked: true,
    watcher: "keys" as const,
    command: "keys ssh unlock",
    since: new Date().toISOString(),
    error: "no key",
  };
  setHubSsh(box.dir, { state: ssh, operations: { demo: ["request:" + request.seq] } });
  const locked = (await webJson(server, "/api/p/demo/diagnostics")) as DiagnosticsResponse;
  assert.deepEqual(locked.hub.ssh, ssh);
  const item = locked.coordinator.pendingRequests[0];
  assert.ok(item?.reason === "ssh_locked");
  assert.equal(item.command, ssh.command);
  assert.equal(item.needsHuman, true);
  assert.deepEqual(locked.coordinator.block, {
    kind: "ssh_locked",
    action: "unlock_ssh",
    needsHuman: true,
    summary: "SSH 鍵の解錠を待っています",
    resolution: "端末で鍵を解錠すると自動で動き出します（画面での再操作は不要です）。",
    command: ssh.command,
  });
  assert.deepEqual(await webJson(server, "/api/p/demo/inbox"), inboxBefore);
  setHubSsh(box.dir, null);
  const archived = archiveProject(box.dir, "demo", { assurance: "tty" });
  block(
    (await webJson(server, "/api/p/demo/diagnostics")).coordinator,
    "project_archived",
    "unarchive_project",
    true,
  );
  assert.deepEqual(await webJson(server, "/api/p/demo/inbox"), {
    ...JSON.parse(
      JSON.stringify(inboxJson(allThreads(box.dir, "demo"), readEvents(box.dir, "demo"))),
    ),
    coordinator: { agent: "claude", model: null, effort: null },
    archived: { projectId: archived.projectId, revision: archived.revision },
    hub: { running: true },
  });
});

test("answers only explain the turn that received them, including a second stop", (t) => {
  const { record, add, create, diagnose } = fixture(t);
  create(T);
  const turn = { thread: T, casmId: record.casmId, turn: 1 };
  const card = add("ask", {
    ...turn,
    origin: "agent",
    question: "続けますか",
    options,
    recommended: 0,
  });
  add("state", { ...turn, state: "blocked", reason: "以前の理由" });
  add("turn.finished", { ...turn, status: "done" });
  const display = () => diagnose().threads[T]!.display!;
  assert.equal(display().state, "awaiting_answer");
  const answer = add("card.answered", {
    thread: T,
    card: "c-" + card.seq,
    origin: "human",
    option: 1,
    label: "はい",
  });
  assert.equal(display().answer, "pending");
  assert.doesNotMatch(display().summary!, /以前の理由/);
  record.status = "running";
  assert.equal(display().answer, "pending");
  turn.turn++;
  add("delivered", { ...turn, seqs: [answer.seq] });
  assert.equal(display().answer, "working");
  record.status = "done";
  add("state", { ...turn, state: "blocked", waitFor: "human", reason: "保存先を待っています" });
  add("turn.finished", { ...turn, status: "done" });
  assert.equal(display().answer, "stopped");
  assert.match(display().summary!, /回答が届いた後.*保存先を待っています.*送って/);
  turn.turn++;
  add("state", { ...turn, state: "blocked" });
  add("turn.finished", { ...turn, status: "done" });
  assert.equal(display().answer, undefined);
  assert.match(display().summary!, /待ち先が指定されていません/);
});

test("rejected questions are explained to the person, coordinator and next wake", (t) => {
  const { record, add, create, diagnose, events } = fixture(t);
  create(T);
  const turn = { thread: T, casmId: record.casmId, turn: 1 };
  const { reason } = read(
    "@casm " + JSON.stringify({ kind: "ask", question: "あ".repeat(605), options, recommended: 0 }),
    "thread",
  ).rejected[0]!;
  add("protocol.rejected", { ...turn, reason });
  add("protocol.rejected", { ...turn, reason: "not JSON" });
  add("state", { ...turn, state: "blocked", reason: "合意待ち" });
  add("turn.finished", { ...turn, status: "done" });
  const report = add("report", { about: T, casmId: turn.casmId, turn: 1, state: "blocked" });
  const display = diagnose().threads[T]!.display!;
  assert.equal(display.state, "no_question");
  assert.match(display.summary!, /届いていません.*605文字.*300文字.*再送/);
  const view = deriveAll(events, () => record).find((v) => v.thread === T)!;
  const views = new Map([[T, view]]);
  for (const text of [
    eventBody(report, new Map(), views, events).text,
    wakeBody("demo", T, [], new Map(), views, events).text,
    threadListText([view], "demo"),
    threadHint(view, "demo"),
  ])
    assert.match(text, /605文字.*300文字/);
  turn.turn++;
  add("ask", { ...turn, origin: "agent", question: "続けますか", options, recommended: 0 });
  add("turn.finished", { ...turn, status: "done" });
  assert.equal(diagnose().threads[T]!.display!.state, "awaiting_answer");
});

test("legacy rejections identify only known question errors and never invent lengths", (t) => {
  const { record, add, create, diagnose } = fixture(t);
  create(T);
  for (const [turn, reason] of [
    [1, "bad question"],
    [2, "not JSON"],
  ] as const) {
    const context = { thread: T, casmId: record.casmId, turn };
    add("protocol.rejected", { ...context, reason });
    add("state", { ...context, state: "blocked" });
    add("turn.finished", { ...context, status: "done" });
    const summary = diagnose().threads[T]!.display!.summary!;
    assert.doesNotMatch(summary, /bad question|605|not JSON/);
    if (turn === 1) assert.match(summary, /届いていません.*1〜300文字.*再送/);
    else assert.doesNotMatch(summary, /再送/);
  }
});

test("read notices give the same next step on the CLI and in diagnostics", (t) => {
  for (const [readAction, fields, expected] of [
    ["grant", { expiresAt: Date.now() + 86400000 }, /調整役が許可.*スレッドが資料/],
    ["grant", { expiresAt: 1 }, /期限が切れ.*再申請/],
    ["deny", {}, /拒否.*再申請/],
    ["deny", { readCode: "unconfigured" }, /管理者.*sharedReadRoot.*再申請.*shared-tmp.*記憶や状態/],
    ["deny", { readCode: "unsupported" }, /この OS では資料の読み取り申請を使えません/],
    ["revoke", {}, /取り消し.*再申請/],
  ] as const) {
    const { record, add, create, events, diagnose } = fixture(t);
    create();
    create(T);
    const turn = { thread: T, casmId: record.casmId, turn: 1 };
    const readPath = "reports/notes.md";
    const request = add("message", {
      ...turn,
      thread: "coord",
      from: T,
      readAction: "request",
      readPath,
    });
    add("state", { ...turn, state: "blocked" });
    add("turn.finished", { ...turn, status: "done" });
    const display = () => diagnose().threads[T]!.display!;
    const hint = () =>
      threadHint(
        deriveAll(events, () => record).find((v) => v.thread === T)!,
        "demo",
      );
    assert.equal(display().state, "read_wait");
    assert.match(hint(), /notes.md.*調整役の許可.*操作は不要/);
    const decision = add("message", {
      thread: T,
      from: "coord",
      readAction,
      readRequest: request.seq,
      readPath,
      ...fields,
    });
    assert.match(display().summary!, expected);
    assert.match(hint(), expected);
    add("delivered", { ...turn, turn: 2, seqs: [decision.seq] });
    add("state", { ...turn, turn: 2, state: "blocked" });
    add("turn.finished", { ...turn, turn: 2, status: "done" });
    assert.equal(display().state, "read_setup");
    add("state", { ...turn, turn: 3, state: "blocked" });
    add("turn.finished", { ...turn, turn: 3, status: "done" });
    assert.equal(display().state, "unknown_wait");
  }
});

test("only a human wait reaches decisions, follow and notifications", (t) => {
  const { config, record, add, create, diagnose, events } = fixture(t);
  create(T);
  let turn = 0;
  for (const [waitFor, state] of [
    ["human", "no_question"],
    ["coordinator", "coordinator_wait"],
    ["external", "external_wait"],
    ["hub", "hub_wait"],
    ["unknown", "unknown_wait"],
    [undefined, "unknown_wait"],
    [DEP, "unknown_wait"],
  ] as const) {
    const fields = { thread: T, casmId: record.casmId, turn: ++turn };
    const line = {
      kind: "state",
      state: "blocked",
      waitFor,
      reason: "人と " + DEP + " の回答待ち",
      ...(waitFor === "human" && {
        task: "端末で検証してください",
        steps: "README の検証手順",
        result: "検証の成否",
      }),
    };
    assert.equal(read("@casm " + JSON.stringify(line), "thread").events.length, 1);
    const stop = add("state", { ...fields, ...line, origin: "agent" });
    add("turn.finished", { ...fields, status: "done" });
    const display = diagnose().threads[T]!.display!;
    assert.equal(display.state, state);
    const report = add("report", {
      about: T,
      casmId: record.casmId,
      turn,
      state: "blocked",
      displayState: display.state,
    });
    const views = deriveAll(events, () => record);
    const expected = waitFor === "human" ? 1 : 0;
    const decisions = decisionsOf(events, views, policyOf(config));
    assert.equal(decisions.counts.stop, expected);
    assert.equal(pickForCaller("demo", events, views, report.seq - 1).length, expected);
    // The queue notifies once. A later stop report must not duplicate that notice.
    assert.deepEqual(
      newDecisions("demo", decisions.items, [], new Set()).map((notice) => notice.kind),
      expected ? ["human_work"] : [],
    );
    assert.deepEqual(pick("demo", events, report.seq - 1), []);
    if (waitFor === "human") {
      const result = add("message", {
        thread: T,
        origin: "human",
        workResult: stop.seq,
        text: "成功",
      });
      add("delivered", { ...fields, turn: turn + 1, seqs: [result.seq] });
    }
    if (!expected)
      assert.doesNotMatch(
        threadHint(
          views.find((v) => v.thread === T)!,
          "demo",
        ),
        /casm thread send/,
      );
    if (waitFor === DEP) assert.match(display.summary!, /このプロジェクトに.*ありません/);
  }
  for (const [state, waitFor] of [
    ["blocked", "other/" + DEP],
    ["review_ready", T],
    ["blocked", "invalid"],
  ]) {
    assert.equal(
      read("@casm " + JSON.stringify({ kind: "state", state, waitFor }), "thread").rejected.length,
      1,
    );
  }
});

test("waits track the current target, including cycles, late registration and closure", (t) => {
  const { record, add, create, diagnose, events } = fixture(t);
  create(T);
  create(DEP, { title: "撮影" });
  const stop = (thread: string, turn: number, state: string, waitFor?: string) => {
    const fields = { thread, turn, casmId: record.casmId };
    add("state", { ...fields, state, waitFor });
    add("turn.finished", { ...fields, status: "done" });
  };
  const display = () => diagnose().threads[T]!.display!;
  const body = (event: Event) =>
    eventBody(
      event,
      new Map(),
      new Map(deriveAll(events, () => record).map((v) => [v.thread, v])),
      events,
    ).text;
  stop(T, 1, "blocked", T);
  assert.match(display().summary!, /循環/);
  stop(T, 2, "blocked", DEP);
  stop(DEP, 1, "blocked", T);
  assert.match(display().summary!, /撮影.*停止中.*循環/);
  stop(DEP, 2, "blocked", "external");
  assert.match(display().summary!, /停止理由/);
  assert.doesNotMatch(display().summary!, /循環/);
  stop(DEP, 3, "review_ready");
  add("post", { thread: DEP, text: "撮影完了 abc1234" });
  assert.match(display().summary!, /撮影.*確認待ち.*調整役/);
  assert.match(
    body(add("report", { about: DEP, state: "review_ready" })),
    new RegExp(T + ".*thread.send"),
  );
  assert.match(
    body(add("report", { about: T, turn: 2, casmId: record.casmId, state: "blocked" })),
    /待ち先の報告: 撮影完了 abc1234/,
  );
  stop(DEP, 4, "failed");
  assert.match(display().summary!, /失敗.*調整役.*再試行/);
  assert.match(body(add("report", { about: DEP, state: "failed" })), /結果を待つスレッド/);
  const closed = add("thread.closed", { thread: DEP, from: "coord" });
  assert.match(display().summary!, /失敗後に終了.*調整役/);
  assert.match(body(closed), /結果を待つスレッド/);
  events.pop();
  add("thread.closed", { thread: DEP, verdict: "adopted" });
  assert.match(display().summary!, /終了.*調整役.*成果/);
  add("message", { thread: T, from: "coord", text: "成果を確認してください" });
  assert.equal(display().state, "resume_pending");
  assert.doesNotMatch(body(add("report", { about: DEP, state: "done" })), /結果を待つスレッド/);
});

test("a wait can cycle through an unstarted dependency and never suppresses a card", (t) => {
  const { record, add, create, diagnose } = fixture(t);
  create(T);
  create(DEP, { after: [T], casmId: "not-started" });
  const fields = { thread: T, casmId: record.casmId, turn: 1 };
  add("state", { ...fields, state: "blocked", waitFor: DEP });
  add("turn.finished", { ...fields, status: "done" });
  assert.match(diagnose().threads[T]!.display!.summary!, /開始待ち.*循環/);
  add("ask", { ...fields, origin: "agent", question: "進めますか", options });
  assert.equal(diagnose().threads[T]!.display!.state, "awaiting_answer");
});

test("a waiting thread mentions a target card only when the target is waiting for its answer", (t) => {
  const { record, add, create, diagnose } = fixture(t);
  create(T);
  create(DEP);
  const turn = { casmId: record.casmId, turn: 1 };
  for (const [thread, waitFor] of [
    [T, DEP],
    [DEP, "external"],
  ] as const) {
    add("state", { ...turn, thread, state: "blocked", waitFor });
    add("turn.finished", { ...turn, thread, status: "done" });
  }
  const ask = {
    ...turn,
    thread: DEP,
    origin: "agent" as const,
    question: "進めますか",
    options,
    recommended: 0,
  };
  for (const irreversible of [false, true]) {
    add("ask", { ...ask, irreversible });
    const { threads } = diagnose();
    const source = threads[T]!.display!;
    const target = threads[DEP]!.display!;
    assert.equal(source.state, "thread_wait");
    assert.equal(source.action, "wait");
    assert.equal(source.summary!.includes("回答待ち"), target.state === "awaiting_answer");
    if (irreversible) assert.equal(target.state, "awaiting_answer");
  }
});
