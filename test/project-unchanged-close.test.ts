import { controlQueue } from "../src/project/reroute.ts";
import { IDENTITY, parentRecord } from "./helpers.ts";
import { requireRecord } from "../src/run.ts";
import { ingestTurn } from "../src/project/ingest.ts";
import { eventBody } from "../src/project/body.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { decisionsOf, decisionPolicy, deriveAll, deriveThread } from "../src/project/derive.ts";
import { threadHint } from "../src/project/render.ts";
import { needsAction } from "../src/project/web/client/model/diagnostics.ts";
import { awaitsPersonOn } from "../src/project/web/client/model/status.ts";
import { deliverySummary } from "../src/project/coordinator.ts";
import { recordHold } from "../src/project/hold.ts";
import { threadDisplay, unchangedLabel, unchangedWait } from "../src/project/thread-state.ts";
import { diagnoseProject, verifyCandidate } from "../src/project/diagnostics.ts";
import { deliveryCandidate, runHub } from "../src/project/hub.ts";
import { append, readConfig, readEvents, setVerify, type Event } from "../src/project/store.ts";
import { newThread, recordLookup } from "../src/project/thread.ts";
import { processStart, readRecord, saveRecord } from "../src/state.ts";
import { hubOnce, projectBox, settle } from "./project-helpers.ts";

const READY =
  '@casm {"kind":"state","state":"review_ready","reason":"確認済み","finding":"修正済みです。変更は不要です。","evidence":"対象のテストが通りました。","unchecked":"実機は未確認です。","next":"追加作業はありません。"}';

function setup(t: { after: (fn: () => void) => void }) {
  const box = projectBox();
  t.after(box.cleanup);
  box.setResult(READY);
  const sweep = async () => {
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    return readEvents(box.dir, "demo");
  };
  // Threads start as the coordinator's request of the given kind; null starts one by hand.
  const start = async (
    options: { after?: string[]; work?: "research" | "review" | "impl" | null } = {},
  ) => {
    const { work = "research", ...rest } = options;
    const request =
      work === null
        ? undefined
        : append(box.dir, "demo", {
            kind: "thread.requested",
            origin: "agent",
            thread: "coord",
            agent: "codex",
            brief: "作業",
            workKind: work,
          });
    const started = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "作業",
      origin: "human",
      ...(request ? { requestSeq: request.seq } : {}),
      ...rest,
    });
    await settle(box.dir);
    return started.thread;
  };
  const closed = (events: Event[], thread: string) =>
    events.find((e) => e.kind === "thread.closed" && e.thread === thread);
  const state = (thread: string) =>
    deriveThread(readEvents(box.dir, "demo"), thread, recordLookup(box.dir)).state;
  return { box, sweep, start, closed, state };
}

test("unchanged research closes on its report without an approval", async (t) => {
  const { sweep, start, closed } = setup(t);
  const thread = await start();
  const done = closed(await sweep(), thread);
  assert.equal(done?.unchanged, true);
  assert.equal(done?.auto, true);
  assert.equal(done?.verdict, undefined);
});

for (const work of ["impl", null] as const)
  test(`unchanged ${work ?? "unrecorded"} work waits for the coordinator`, async (t) => {
    const { box, sweep, start, closed, state } = setup(t);
    const thread = await start({ work });
    for (let i = 0; i < 2; i++) assert.equal(closed(await sweep(), thread), undefined);
    assert.equal(state(thread), "review_ready");
    assert.equal(
      deriveThread(readEvents(box.dir, "demo"), thread, recordLookup(box.dir)).unchanged?.automatic,
      false,
    );
  });

test("a report waiting on undelivered input closes after a later turn without a new state", async (t) => {
  const { box, sweep, start, closed, state } = setup(t);
  const thread = await start();
  // Input that reached the ledger after the report keeps the thread open until it is read.
  append(box.dir, "demo", {
    kind: "message",
    origin: "agent",
    thread,
    from: "coord",
    text: "対象が取り込まれました",
  });
  box.setResult("知らせを確認しました。結論は前の報告のままです。");
  let events = await sweep();
  assert.equal(closed(events, thread), undefined);
  // The later turn declared nothing, so the thread is idle on its earlier review_ready.
  for (let i = 0; i < 5 && !closed(events, thread); i++) events = await sweep();
  const done = closed(events, thread);
  assert.equal(done?.unchanged, true);
  const finished = events.filter((e) => e.kind === "turn.finished" && e.thread === thread);
  assert.equal(finished.length, 2);
  assert.ok(done!.seq > finished[1]!.seq);
  assert.equal(state(thread), "done");
  // The coordinator hears the completion, not a separate report of the idle state.
  assert.ok(!events.some((e) => e.kind === "report" && e.about === thread && e.state === "idle"));
  assert.ok(events.some((e) => e.kind === "report" && e.about === thread && e.state === "done"));
});

test("a held unchanged review needs the person to release it, then closes on the next sweep", async (t) => {
  const { box, sweep, start, closed } = setup(t);
  const thread = await start({ work: "review" });
  const proof = { assurance: "tty" } as const;
  recordHold(box.dir, "demo", thread, true, "本人が見る", proof);
  for (let i = 0; i < 2; i++) {
    const events = await sweep();
    assert.equal(closed(events, thread), undefined);
    const view = deriveThread(events, thread, recordLookup(box.dir));
    assert.equal(view.state, "review_ready");
    assert.equal(awaitsPersonOn(view, threadDisplay(view)), true);
    assert.match(deliverySummary(box.dir, "demo"), /本人が結果報告を確認して納品前確認を解除/);
    assert.equal(deliveryCandidate(view, events, readConfig(box.dir, "demo")), false);
  }
  recordHold(box.dir, "demo", thread, false, undefined, proof);
  const released = deriveThread(readEvents(box.dir, "demo"), thread, recordLookup(box.dir));
  assert.equal(awaitsPersonOn(released, threadDisplay(released)), false);
  assert.equal(closed(await sweep(), thread)?.unchanged, true);
});

test("a human task still blocked after a report prevents unchanged closure", async (t) => {
  const { box, sweep, start, closed } = setup(t);
  const thread = await start({ work: "review" });
  append(box.dir, "demo", {
    kind: "message",
    origin: "agent",
    from: "coord",
    thread,
    text: "実機での確認も必要です",
  });
  box.setResult(
    '@casm {"kind":"state","state":"blocked","waitFor":"human","reason":"実機での確認待ち","task":"実機で起動してください","steps":"README の起動手順","result":"起動できたか知らせてください"}',
  );
  await sweep();
  for (let i = 0; i < 2; i++) {
    const events = await sweep();
    const view = deriveThread(events, thread, recordLookup(box.dir));
    assert.equal(view.state, "blocked");
    assert.equal(view.waitFor, "human");
    assert.equal(closed(events, thread), undefined);
  }
  // A follow-up report can be complete while the person's task is outstanding.
  append(box.dir, "demo", {
    kind: "message",
    origin: "agent",
    from: "coord",
    thread,
    text: "現時点の調査結果を報告してください",
  });
  box.setResult(READY);
  await sweep();
  const events = await sweep();
  const view = deriveThread(events, thread, recordLookup(box.dir));
  assert.equal(view.humanWork?.task, "実機で起動してください");
  assert.equal(view.unchanged?.report?.finding, "修正済みです。変更は不要です。");
  assert.equal(view.unchanged?.blocker, "本人の作業が残っています");
  assert.equal(closed(events, thread), undefined);
});

test("quoted punctuation and list numbers preserve the first sentence of a two-sentence report", async (t) => {
  const { box, sweep, start, closed } = setup(t);
  const first = "1. 「完了。」と表示されました。";
  box.setResult(
    READY.replace("修正済みです。変更は不要です。", first + "２．『保存済み。』も確認しました。"),
  );
  const thread = await start();
  const events = await sweep();
  assert.equal(closed(events, thread)?.unchanged, true);
  assert.equal(deriveThread(events, thread, recordLookup(box.dir)).unchanged?.first, first);
});

test("an edit after the implementation report changes the label on the next sweep", async (t) => {
  const { box, sweep, start } = setup(t);
  const thread = await start({ work: "impl" });
  const view = async () => deriveThread(await sweep(), thread, recordLookup(box.dir));
  const clean = await view();
  assert.equal(unchangedLabel(clean.unchanged!), "変更なしで完了");
  const file = join(readRecord(box.dir, clean.casmId!).worktree!.path, ".gitkeep");
  writeFileSync(file, "未保存");
  const dirty = await view();
  assert.equal(unchangedLabel(dirty.unchanged!), "作業場所の確認待ち");
  assert.match(unchangedWait(dirty.unchanged!), /未保存/);
  writeFileSync(file, "");
  assert.equal(unchangedLabel((await view()).unchanged!), "変更なしで完了");
});

test("a running verify keeps an unchanged thread open until it finishes", async (t) => {
  const { box, sweep, start, closed } = setup(t);
  const thread = await start();
  setVerify(box.dir, "demo", { command: ["true"] });
  const casmId = deriveThread(readEvents(box.dir, "demo"), thread, recordLookup(box.dir)).casmId!;
  const started = append(box.dir, "demo", {
    kind: "verify.started",
    origin: "hub",
    thread: "coord",
    about: thread,
    commit: readRecord(box.dir, casmId).worktree!.head,
    command: "true",
    commandKey: JSON.stringify(["true"]),
    pid: process.pid,
    pidStart: processStart(process.pid),
  });
  for (let i = 0; i < 2; i++) assert.equal(closed(await sweep(), thread), undefined);
  append(box.dir, "demo", {
    kind: "verify.finished",
    origin: "hub",
    thread: "coord",
    about: thread,
    started: started.seq,
    ok: true,
    exitCode: 0,
  });
  assert.equal(closed(await sweep(), thread)?.unchanged, true);
});

test("a read request still waiting for the coordinator keeps a later idle turn open", async (t) => {
  const { box, sweep, start, closed, state } = setup(t);
  const thread = await start();
  const casmId = deriveThread(readEvents(box.dir, "demo"), thread, recordLookup(box.dir)).casmId!;
  append(box.dir, "demo", {
    kind: "message",
    origin: "agent",
    thread,
    from: "coord",
    text: "追加の確認をお願いします",
  });
  box.setResult("資料を申請しました。");
  let events = await sweep();
  for (let i = 0; i < 5 && state(thread) !== "idle"; i++) events = await sweep();
  assert.equal(state(thread), "idle");
  // The later turn sent a read request and declared no state.
  const request = append(box.dir, "demo", {
    kind: "message",
    origin: "agent",
    thread: "coord",
    from: thread,
    casmId,
    turn: 2,
    readAction: "request",
    readPath: "notes.md",
    text: "読み取り申請 " + thread + " / notes.md。目的 確認",
  });
  for (let i = 0; i < 2; i++) assert.equal(closed(await sweep(), thread), undefined);
  append(box.dir, "demo", {
    kind: "message",
    origin: "agent",
    thread,
    from: "coord",
    readAction: "deny",
    readRequest: request.seq,
    readPath: "notes.md",
    text: "読み取り拒否 notes.md。不要です。",
  });
  box.setResult("拒否を確認しました。結論は前の報告のままです。");
  events = await sweep();
  for (let i = 0; i < 5 && !closed(events, thread); i++) events = await sweep();
  assert.equal(closed(events, thread)?.unchanged, true);
});

test("an unanswered card keeps an unchanged thread open", async (t) => {
  const { box, sweep, start, closed } = setup(t);
  const ask = {
    kind: "ask",
    question: "どちらで進めますか",
    options: [
      { label: "A", consequence: "A で進める" },
      { label: "B", consequence: "B で進める" },
    ],
    recommended: 0,
  };
  box.setResult(`@casm ${JSON.stringify(ask)}\n${READY}`);
  const thread = await start();
  for (let i = 0; i < 2; i++) assert.equal(closed(await sweep(), thread), undefined);
});

test("an untracked file keeps an unchanged thread open", async (t) => {
  const { box, sweep, start, closed } = setup(t);
  const thread = await start();
  const casmId = deriveThread(readEvents(box.dir, "demo"), thread, recordLookup(box.dir)).casmId!;
  writeFileSync(join(readRecord(box.dir, casmId).worktree!.path, "notes.md"), "未追跡");
  const events = await sweep();
  assert.equal(deriveThread(events, thread, recordLookup(box.dir)).unchanged?.dirty, true);
  assert.equal(closed(events, thread), undefined);
  for (let i = 0; i < 2; i++) assert.equal(closed(await sweep(), thread), undefined);
});

test("unchanged research stays open while another thread waits on it with after", async (t) => {
  const { box, sweep, start, closed } = setup(t);
  const first = await start();
  const second = await start({ after: [first] });
  let events = await sweep();
  assert.equal(closed(events, first), undefined);
  // When the waiting thread is closed by other means, the unchanged one closes on the next sweep.
  append(box.dir, "demo", {
    kind: "thread.closed",
    origin: "human",
    thread: second,
    verdict: "discarded",
  });
  events = await sweep();
  assert.equal(closed(events, first)?.unchanged, true);
});

function makeCoordinator(dir: string) {
  const record = requireRecord(dir, parentRecord(dir, null));
  record.project = { name: "demo", role: "coordinator", thread: "coord" };
  saveRecord(dir, record);
  append(dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: "coord",
    casmId: record.casmId,
    handle: record.aliases[0],
    role: "coordinator",
    mode: "read-only",
  });
  return record;
}

function coordinatorClose(dir: string, thread: string, record = makeCoordinator(dir)) {
  const close = { kind: "thread.close", thread, unchanged: true, reason: "修正済みと確認" };
  assert.ok(ingestTurn(dir, record, "@casm " + JSON.stringify(close), "done", null, false).ok);
  return readEvents(dir, "demo").at(-2)!;
}

for (const work of ["impl", null] as const)
  test("coordinator closes a clean result without approval, work=" + work, async (t) => {
    const { box, start, sweep } = setup(t);
    setVerify(box.dir, "demo", { command: ["true"] });
    const thread = await start({ work });
    await sweep();
    const events = await sweep();
    const view = deriveThread(events, thread, recordLookup(box.dir));
    assert.equal(view.delivery, undefined);
    assert.equal(deliveryCandidate(view, events, readConfig(box.dir, "demo")), false);
    assert.equal(verifyCandidate(view, events), false);
    assert.equal(view.unchanged?.first, "修正済みです。");
    assert.equal(
      decisionsOf(events, [view], decisionPolicy(readConfig(box.dir, "demo"), events)).items.length,
      0,
    );
    assert.ok(!events.some((e) => e.kind === "verify.started" || e.kind.startsWith("delivery.")));
    const done = coordinatorClose(box.dir, thread);
    assert.equal(done.kind, "thread.closed", String(done.reason));
    assert.equal(done.unchanged, true);
    assert.equal(done.reason, "修正済みと確認");
    const result = deriveThread(readEvents(box.dir, "demo"), thread, recordLookup(box.dir));
    assert.equal(result.state, "done");
    assert.equal(result.closedFailed, undefined);
    assert.equal(result.unchanged?.report?.unchecked, "実機は未確認です。");
  });

for (const problem of [
  "commit",
  "dirty",
  "hold",
  "card",
  "input",
  "after",
  "missing",
  "long",
] as const) {
  test("coordinator refuses unchanged closure with " + problem, async (t) => {
    const { box, start, closed } = setup(t);
    if (problem === "commit") Object.assign(box.env, IDENTITY, { FAKE_WRITE: "work.txt" });
    if (problem === "missing") box.setResult(READY.replace(',"next":"追加作業はありません。"', ""));
    if (problem === "long") box.setResult(READY.replace("実機は未確認です。", "一。二。三。"));
    if (problem === "card")
      box.setResult(
        '@casm {"kind":"ask","question":"選択","options":[{"label":"A","consequence":"甲"},{"label":"B","consequence":"乙"}],"recommended":0}\n' +
          READY,
      );
    const thread = await start({ work: "impl" });
    const events = () => readEvents(box.dir, "demo");
    const id = deriveThread(events(), thread, recordLookup(box.dir)).casmId!;
    if (problem === "commit") assert.ok(readRecord(box.dir, id).worktree!.commits);
    if (problem === "dirty")
      writeFileSync(join(readRecord(box.dir, id).worktree!.path, "note"), "未保存");
    if (problem === "hold")
      append(box.dir, "demo", { kind: "delivery.hold", origin: "human", thread, hold: true });
    if (problem === "input")
      append(box.dir, "demo", { kind: "message", origin: "human", thread, text: "続き" });
    if (problem === "after") await start({ after: [thread] });
    const rejection = coordinatorClose(box.dir, thread);
    assert.equal(rejection.kind, "protocol.rejected");
    assert.match(
      String(rejection.reason),
      {
        commit: /コミット/,
        dirty: /作業場所/,
        hold: /納品前確認/,
        card: /未回答/,
        input: /未配達/,
        after: /結果を待つ後続/,
        missing: /next/,
        long: /unchecked/,
      }[problem]!,
    );
    assert.equal(closed(events(), thread), undefined);
  });
}

test("an incomplete research report needs correction before automatic closure", async (t) => {
  const { box, start, sweep, closed } = setup(t);
  box.setResult(READY.replace(',"evidence":"対象のテストが通りました。"', ""));
  const thread = await start();
  const events = await sweep();
  assert.equal(closed(events, thread), undefined);
  const view = deriveThread(events, thread, recordLookup(box.dir));
  const report = events.find((e) => e.kind === "report" && e.about === thread)!;
  const body = eventBody(report, new Map(), new Map([[thread, view]]), events).text;
  assert.match(body, /evidence/);
  assert.match(body, /thread.send/);
  append(box.dir, "demo", {
    kind: "message",
    origin: "agent",
    thread,
    from: "coord",
    text: "根拠を添えて再提出",
  });
  box.setResult(READY);
  await sweep();
  assert.equal(closed(await sweep(), thread)?.unchanged, true);
});

function checkInitialReport(prompt: string) {
  assert.match(prompt, /^> 何が分かったか　修正済みです。変更は不要です。$/m);
  assert.match(prompt, /^> 根拠　対象のテストが通りました。$/m);
  assert.match(prompt, /^> 未確認　実機は未確認です。$/m);
  assert.match(prompt, /^> 次にすること　追加作業はありません。$/m);
}

test("default reroute starts on a clean impl report without waiting for adoption", async (t) => {
  const { box, start, sweep, state } = setup(t);
  const thread = await start({ work: "impl" });
  const message = append(box.dir, "demo", {
    kind: "message",
    origin: "agent",
    from: "coord",
    thread,
    text: "移送する追加の依頼",
  });
  const moved = controlQueue(
    box.dir,
    "demo",
    thread,
    { action: "reroute", seqs: [message.seq] },
    { assurance: "tty" },
  );
  assert.equal(moved.waitDelivery, true);
  await sweep();
  const events = await sweep();
  const target = events.find(
    (e) => e.kind === "thread.created" && e.requestSeq === moved.requestSeq,
  )!;
  assert.deepEqual(target.after, [thread]);
  const record = readRecord(box.dir, String(target.casmId));
  assert.equal(record.turns.length, 1);
  assert.match(record.prompt, /移送する追加の依頼/);
  checkInitialReport(record.prompt);
  assert.equal(state(thread), "review_ready");
  assert.equal(state(target.thread!), "review_ready");
  assert.match(
    deriveThread(events, thread, recordLookup(box.dir)).unchanged?.blocker ?? "",
    /結果を待つ後続/,
  );
  const coord = makeCoordinator(box.dir);
  assert.equal(coordinatorClose(box.dir, target.thread!, coord).kind, "thread.closed");
  const source = deriveThread(readEvents(box.dir, "demo"), thread, recordLookup(box.dir));
  assert.equal(source.unchanged?.blocker, undefined);
  assert.equal(coordinatorClose(box.dir, thread, coord).kind, "thread.closed");
});

test("an after worker receives all four fields even if the source already closed", async (t) => {
  const { box, start, sweep, state } = setup(t);
  const source = await start();
  await sweep();
  assert.equal(state(source), "done");
  const target = await start({ after: [source] });
  const events = await sweep();
  const view = deriveThread(events, target, recordLookup(box.dir));
  checkInitialReport(readRecord(box.dir, view.casmId!).prompt);
});

test("a pending reroute rechecks the worktree when starting the destination", async (t) => {
  const { box, start, sweep, state } = setup(t);
  const thread = await start({ work: "impl" });
  const message = append(box.dir, "demo", {
    kind: "message",
    origin: "agent",
    from: "coord",
    thread,
    text: "別の依頼",
  });
  const moved = controlQueue(
    box.dir,
    "demo",
    thread,
    { action: "reroute", seqs: [message.seq] },
    { assurance: "tty" },
  );
  const events = await sweep();
  const target = events.find(
    (e) => e.kind === "thread.created" && e.requestSeq === moved.requestSeq,
  )!;
  const source = deriveThread(events, thread, recordLookup(box.dir));
  const path = join(readRecord(box.dir, source.casmId!).worktree!.path, ".gitkeep");
  writeFileSync(path, "未保存");
  for (let i = 0; i < 3; i++) {
    const ledger = await sweep();
    assert.equal(state(target.thread!), "waiting");
    const views = deriveAll(ledger, recordLookup(box.dir));
    const diagnostics = diagnoseProject(readConfig(box.dir, "demo"), ledger, views, {
      running: true,
      ssh: null,
      maxConcurrent: 1,
      activeCount: 0,
      activeWorkers: [],
    });
    const block = diagnostics.threads[target.thread!]!.block;
    assert.ok(block?.kind === "waiting_after");
    assert.equal(needsAction(block, diagnostics), false);
    const destination = views.find((v) => v.thread === target.thread)!;
    assert.match(
      threadHint(destination, "demo", views),
      /移送元に未保存の変更.*記録するか元に戻す/,
    );
    assert.equal(block.needsHuman, false);
    assert.match(block.summary, /移送元に未保存の変更/);
    assert.match(block.resolution, /記録するか元に戻す/);
    assert.doesNotMatch(block.summary + block.resolution, /条件がそろいました|次の巡回/);
    const result = views.find((v) => v.thread === thread)!.unchanged!;
    assert.match(unchangedWait(result), /未保存の変更.*記録するか元に戻す/);
    assert.equal(
      ledger.filter((e) => e.kind === "thread.unchanged" && e.thread === thread && e.dirty).length,
      1,
    );
  }
  writeFileSync(path, "");
  const resumed = await sweep();
  assert.equal(state(target.thread!), "review_ready");
  const restored = deriveThread(resumed, thread, recordLookup(box.dir)).unchanged!;
  assert.equal(restored.dirty, undefined);
  assert.doesNotMatch(unchangedWait(restored), /未保存/);
});
