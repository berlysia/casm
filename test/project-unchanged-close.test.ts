import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveThread } from "../src/project/derive.ts";
import { runHub } from "../src/project/hub.ts";
import { append, readEvents, type Event } from "../src/project/store.ts";
import { newThread, recordLookup } from "../src/project/thread.ts";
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
  const start = async (options: { after?: string[] } = {}) => {
    const started = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "作業",
      origin: "human",
      ...options,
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

test("unchanged work that is not a review closes on its report without an approval", async (t) => {
  const { sweep, start, closed } = setup(t);
  const thread = await start();
  const done = closed(await sweep(), thread);
  assert.equal(done?.unchanged, true);
  assert.equal(done?.auto, true);
  assert.equal(done?.verdict, undefined);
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

test("unchanged work stays open while another thread waits on it with after", async (t) => {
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
