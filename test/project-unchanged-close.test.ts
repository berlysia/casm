import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { deriveThread } from "../src/project/derive.ts";
import { runHub } from "../src/project/hub.ts";
import { append, readEvents, setVerify, type Event } from "../src/project/store.ts";
import { newThread, recordLookup } from "../src/project/thread.ts";
import { processStart, readRecord } from "../src/state.ts";
import { hubOnce, projectBox, settle } from "./project-helpers.ts";

const READY = '@casm {"kind":"state","state":"review_ready","reason":"確認済み"}';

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
  test(`unchanged ${work ?? "unrecorded"} work stays open for a delivery approval`, async (t) => {
    const { box, sweep, start, closed, state } = setup(t);
    const thread = await start({ work });
    for (let i = 0; i < 2; i++) assert.equal(closed(await sweep(), thread), undefined);
    assert.equal(state(thread), "review_ready");
    assert.equal(
      deriveThread(readEvents(box.dir, "demo"), thread, recordLookup(box.dir)).delivery?.stage,
      "review",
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
  assert.ok(
    !events.some((e) => e.kind === "report" && e.about === thread && e.state === "idle"),
  );
  assert.ok(
    events.some((e) => e.kind === "report" && e.about === thread && e.state === "done"),
  );
});

test("a hold keeps an unchanged thread open", async (t) => {
  const { box, sweep, start, closed } = setup(t);
  const thread = await start();
  append(box.dir, "demo", {
    kind: "delivery.hold",
    origin: "human",
    thread,
    hold: true,
    reason: "本人が見る",
  });
  for (let i = 0; i < 2; i++) assert.equal(closed(await sweep(), thread), undefined);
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
