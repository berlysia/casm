import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { append, readEvents, readConfig } from "../src/project/store.ts";
import { controlQueue } from "../src/project/reroute.ts";
import { holdEvents, holdReleased, inheritHold, recordHold } from "../src/project/hold.ts";
import type { Event } from "../src/project/store.ts";
import { deliveryGate } from "../src/project/derive.ts";
import { threadDisplay } from "../src/project/thread-state.ts";
import { approvedDelivery, pendingInputReason } from "../src/project/delivery-state.ts";
import { recordMessage } from "../src/project/human.ts";
import { threadView, startWaiting } from "../src/project/thread.ts";
import { processRequests } from "../src/project/coordinator.ts";
import { steerDir, steerInbox } from "../src/project/steer-inbox.ts";
import { ingestTurn } from "../src/project/ingest.ts";
import { readRecord, type SessionRecord } from "../src/state.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { projectBox, settle } from "./project-helpers.ts";
import { cli } from "./helpers.ts";

const thread = "t-aabbccdd";
const tty = { assurance: "tty" } as const;
const setup = () => {
  const box = projectBox();
  const add = (kind: string, fields: Record<string, unknown> = {}) =>
    append(box.dir, "demo", { kind, thread, origin: "hub", ...fields });
  add("thread.created", {
    agent: "claude",
    title: "元の題",
    casmId: "00000000-0000-4000-8000-000000000001",
    after: ["t-11111111"],
  });
  const send = (from = "coord") => add("message", { origin: "agent", from, text: "追加 " + from });
  const events = () => readEvents(box.dir, "demo");
  const move = (...seqs: number[]) =>
    controlQueue(box.dir, "demo", thread, { action: "reroute", seqs }, tty);
  return { ...box, add, events, send, move };
};

test("reroute is all-or-none, preserves message order, sender, attachments and taint", (t) => {
  const b = setup();
  t.after(b.cleanup);
  const a = b.send(),
    other = b.send("t-12345678");
  const file = { id: "human/att/a/data", name: "data", bytes: 1, mime: "text/plain", sha256: "a" };
  const last = b.add("message", { origin: "human", text: "人の依頼", attachments: [file] });
  b.add("queue.claimed", { seqs: [other.seq] });
  assert.throws(() => b.move(a.seq, other.seq), { exitCode: 4 });
  assert.throws(() => b.move(a.seq, a.seq), { exitCode: 2 });
  const out = b.move(last.seq, a.seq);
  const req = b.events().at(-1)!;
  assert.equal(out.requestSeq, req.seq);
  assert.deepEqual(req.seqs, [a.seq, last.seq]);
  assert.deepEqual(req.attachments, [file]);
  assert.equal(req.tainted, true);
  assert.match(
    String(req.brief),
    /元の題[\s\S]*調整役からの追加の依頼[\s\S]*追加 coord[\s\S]*人の依頼/,
  );
  assert.throws(() => b.move(last.seq), { exitCode: 4 });
  assert.deepEqual(
    threadView(b.dir, "demo", thread).undelivered.map((e) => e.seq),
    [other.seq],
  );
});

test("legacy hook is recalled before moving, claimed and reserved messages cannot move", (t) => {
  const b = setup();
  t.after(b.cleanup);
  mkdirSync(steerDir(b.dir), { recursive: true });
  const path = steerInbox(b.dir, "a");
  const a = b.send(),
    c = b.send();
  const inbox = {
    project: "demo",
    thread,
    casmId: "00000000-0000-4000-8000-000000000001",
    turn: 1,
    text: "pending",
  };
  writeFileSync(path, JSON.stringify({ ...inbox, seqs: [a.seq] }));
  writeFileSync(path + ".old.claimed", JSON.stringify({ ...inbox, seqs: [c.seq] }));
  assert.throws(() => b.move(c.seq), { exitCode: 4 });
  b.move(a.seq);
  assert.equal(existsSync(path), false);
});

test("coordinator controls only its own messages and approved branches refuse peer and coordinator sends", (t) => {
  const b = setup();
  t.after(b.cleanup);
  const peer = "t-11223344";
  b.add("thread.created", { thread: "coord", casmId: "b" });
  b.add("thread.created", { thread: peer, casmId: "c" });
  b.add("thread.linked", { from: peer, to: thread });
  const one = b.send(),
    two = b.send(),
    foreign = b.send(peer),
    human = b.add("message", { origin: "human", text: "x" });
  const ingest = (who: string, ...lines: object[]) => {
    const coord = who === "coord";
    const rec = {
      project: { name: "demo", thread: who, role: coord ? "coordinator" : "thread" },
      casmId: coord ? "b" : "c",
      turns: [],
    } as unknown as SessionRecord;
    assert.ok(
      ingestTurn(
        b.dir,
        rec,
        lines.map((e) => "@casm " + JSON.stringify(e)).join("\n"),
        "done",
        null,
        false,
      ).ok,
    );
  };
  const act = (seq: number, kind = "message.withdraw") => ({ kind, thread, seqs: [seq] });
  ingest("coord", act(human.seq), act(foreign.seq), act(one.seq), act(one.seq), {
    ...act(two.seq, "message.reroute"),
    waitDelivery: false,
  });
  assert.equal(b.events().filter((e) => e.kind === "protocol.rejected").length, 3);
  assert.equal(b.events().find((e) => e.kind === "message.rerouted")?.waitDelivery, false);
  assert.deepEqual(
    threadView(b.dir, "demo", thread).undelivered.map((e) => e.seq),
    [foreign.seq, human.seq],
  );
  const info = { kind: "thread.send", thread, text: "参考", notice: true };
  ingest("coord", info);
  const notice = threadView(b.dir, "demo", thread).notices![0]!;
  assert.equal(notice.text, "参考");
  ingest("coord", act(notice.seq));
  assert.equal(threadView(b.dir, "demo", thread).notices, undefined);
  ingest("coord", { ...info, files: ["human/att/a/test.png"] });
  assert.match(String(b.events().findLast((e) => e.kind === "protocol.rejected")?.reason), /参考連絡/);
  b.add("delivery.approved");
  ingest(peer, { kind: "send", to: thread, text: "extra" }, act(human.seq));
  ingest("coord", { kind: "thread.send", thread, text: "extra" });
  assert.equal(
    b.events().filter((e) => e.kind === "protocol.rejected" && /別スレッド/.test(String(e.reason)))
      .length,
    2,
  );
  recordMessage(b.dir, "demo", thread, "追送", tty);
  assert.equal(approvedDelivery(b.events(), thread), undefined);
  assert.equal(threadView(b.dir, "demo", thread).delivery?.stage, "review");
});

test("withdrawal clears pending gates only after the last message; unrelated stops survive", (t) => {
  const b = setup();
  t.after(b.cleanup);
  const a = b.send(),
    c = b.send();
  b.add("delivery.progress", { stage: "stopped", reason: pendingInputReason });
  b.add("delivery.gate", { reason: pendingInputReason });
  const view = () => threadView(b.dir, "demo", thread).delivery;
  b.move(a.seq);
  assert.ok(deliveryGate(b.events(), thread));
  assert.equal(view()?.stage, "stopped");
  controlQueue(b.dir, "demo", thread, { action: "withdraw", seqs: [c.seq] }, tty);
  assert.equal(view()?.stage, "review");
  assert.equal(view()?.reason, null);
  assert.equal(deliveryGate(b.events(), thread), undefined);
  b.add("delivery.progress", { stage: "stopped", reason: "remote error" });
  assert.equal(view()?.stage, "stopped");
});

test("same head successful review clears stop and gate, failed turn does not", async (t) => {
  const w = await fixture(t);
  const add = (kind: string, fields: Record<string, unknown>) =>
    append(w.dir, "demo", { origin: "hub", thread: w.thread, casmId: w.casmId, kind, ...fields });
  add("delivery.progress", { stage: "stopped", reason: "old" });
  add("delivery.gate", { reason: "old" });
  add("turn.finished", { turn: 2, status: "failed" });
  assert.equal(w.view().delivery?.stage, "stopped");
  assert.ok(deliveryGate(w.events(), w.thread));
  add("state", { turn: 3, state: "review_ready" });
  add("turn.finished", { turn: 3, status: "done" });
  assert.equal(w.view().delivery?.stage, "review");
  assert.equal(w.view().delivery?.reason, null);
  assert.equal(deliveryGate(w.events(), w.thread), undefined);
});

test("delivery waits for adoption, then launches once with the original branch context", async (t) => {
  const w = await fixture(t);
  const msg = append(w.dir, "demo", {
    kind: "message",
    thread: w.thread,
    origin: "agent",
    from: "coord",
    text: "作業の続き",
  });
  append(w.dir, "demo", {
    kind: "delivery.progress",
    thread: w.thread,
    origin: "hub",
    stage: "stopped",
    reason: pendingInputReason,
  });
  assert.equal(threadDisplay(w.view()).state, "resume_pending");
  const moved = controlQueue(w.dir, "demo", w.thread, { action: "reroute", seqs: [msg.seq] }, tty);
  const original = w.view();
  assert.equal(threadDisplay(original).state, "review_ready");
  assert.equal(original.delivery?.stage, "review");
  assert.equal(original.delivery?.reason, null);
  assert.equal(original.undelivered.length, 0);
  assert.equal(threadDisplay(original).answer, undefined);
  const run = () => processRequests(w.dir, w.env, "demo", readConfig(w.dir, "demo"));
  assert.equal(await run(), 1);
  assert.equal(await run(), 0);
  const created = w.events().find((e) => e.requestSeq === moved.requestSeq)!;
  assert.deepEqual(created.after, [w.thread]);
  const view = () => threadView(w.dir, "demo", created.thread!);
  await startWaiting(w.dir, w.env, "demo");
  assert.equal(view().state, "waiting");
  assert.equal(w.view().state, "review_ready");
  w.approve(w.plan().id);
  w.run();
  assert.equal(w.view().state, "done");
  await startWaiting(w.dir, w.env, "demo");
  await settle(w.dir);
  const prompt = readRecord(w.dir, String(created.casmId)).prompt;
  assert.match(prompt, /作業の続き/);
  assert.ok(prompt.includes(w.tree.head));
  assert.equal(view().turns, 1);
});

test("CLI refuses non-terminal queue operations", async (t) => {
  const b = setup();
  t.after(b.cleanup);
  const seq = b.send().seq;
  for (const action of ["withdraw", "reroute"])
    assert.equal((await cli(b.env, ["thread", action, "demo", thread, String(seq)])).code, 13);
});

test("reroute carries the hold and its reason into the new waiting thread", async (t) => {
  const b = setup();
  t.after(b.cleanup);
  recordHold(b.dir, "demo", thread, true, "画像を確認", tty);
  const moved = b.move(b.send().seq);
  assert.equal(await processRequests(b.dir, b.env, "demo", readConfig(b.dir, "demo")), 1);
  const created = b.events().find(
    (e) => e.kind === "thread.created" && e.requestSeq === moved.requestSeq,
  );
  assert.ok(created?.thread);
  assert.notEqual(created.thread, thread);
  const next = threadView(b.dir, "demo", created.thread);
  assert.equal(next.state, "waiting");
  assert.equal(next.deliveryHold?.reason, "画像を確認");
  assert.equal(next.deliveryHold?.origin, "human");
});

test("inheritHold reads the source's latest hold and keeps whoever set it", () => {
  let seq = 0;
  const ev = (fields: Record<string, unknown>) =>
    ({ v: 1, seq: ++seq, at: "", kind: "delivery.hold", thread, ...fields }) as Event;
  const human = ev({ origin: "human", assurance: "passkey", hold: true, reason: "本人" });
  const coord = ev({ origin: "agent", from: "coord", casmId: "c", turn: 1, hold: true });
  const off = ev({ origin: "human", assurance: "tty", hold: false });
  const elsewhere = ev({ thread: "t-12121212", origin: "human", assurance: "tty", hold: true });
  const run = (events: Event[], source: string | undefined = thread) =>
    inheritHold(events, "t-99999999", source);
  assert.deepEqual(run([human]), {
    origin: "human",
    assurance: "passkey",
    kind: "delivery.hold",
    thread: "t-99999999",
    hold: true,
    reason: "本人",
    inheritedFrom: { thread, seq: human.seq },
  });
  const byCoord = run([human, coord]);
  assert.equal(byCoord?.origin, "agent");
  assert.equal(byCoord?.from, "coord");
  assert.equal(byCoord?.reason, undefined);
  assert.equal(byCoord?.casmId, undefined);
  const worker = ev({ origin: "agent", from: thread, hold: true, reason: "画面を確認" });
  const byWorker = run([worker]);
  assert.equal(byWorker?.origin, "agent");
  assert.equal(byWorker?.from, thread);
  assert.equal(byWorker?.reason, "画面を確認");
  const moved = ev({ ...byWorker });
  assert.equal(inheritHold([moved], "t-88888888", moved.thread)?.from, thread);
  assert.equal(run([human, off]), undefined);
  assert.equal(run([]), undefined);
  assert.equal(inheritHold([human], "t-99999999", undefined), undefined);
  // Another thread's later hold is not the source's.
  assert.equal(run([human, off, elsewhere]), undefined);
  assert.deepEqual(run([human, elsewhere])?.inheritedFrom, { thread, seq: human.seq });
});

test("a released hold prevents worker requests across repeated moves", () => {
  const events: Event[] = [
    { v: 1, seq: 1, at: "", kind: "delivery.hold", thread, origin: "human", hold: false },
  ];
  let source = thread;
  for (const target of ["t-99999999", "t-88888888"]) {
    assert.equal(holdReleased(events, target), false);
    assert.equal(holdReleased(events, source), true);
    events.push({
      v: 1,
      seq: events.length + 1,
      at: "",
      kind: "thread.created",
      thread: target,
      origin: "hub",
      mode: "worktree",
      holdReleased: holdReleased(events, source),
    });
    const worker = { origin: "agent" as const, from: target, casmId: "worker", turn: 1 };
    const changes = holdEvents(events, target, "再申請", worker);
    assert.deepEqual(
      changes.map((e) => e.kind),
      ["delivery.hold.refused"],
    );
    assert.match(String(changes[0]?.reason), /解除/);
    source = target;
  }
});

// The hold is read from the source when the new thread is created, not when the move is asked.
const spawned = (b: ReturnType<typeof setup>, requestSeq: number | null) => {
  const event = b.events().find((e) => e.kind === "thread.created" && e.requestSeq === requestSeq);
  assert.ok(event?.thread);
  return {
    view: threadView(b.dir, "demo", event.thread),
    hold: b.events().find((e) => e.kind === "delivery.hold" && e.thread === event.thread),
  };
};
const spawn = (b: ReturnType<typeof setup>) =>
  processRequests(b.dir, b.env, "demo", readConfig(b.dir, "demo"));
const coordHold = (b: ReturnType<typeof setup>, reason: string) =>
  holdEvents(b.events(), thread, reason, {
    origin: "agent",
    from: "coord",
    casmId: "c",
    turn: 1,
  }).forEach((e) => append(b.dir, "demo", e));

test("a hold set after the reroute request reaches the new thread under the person's name", async (t) => {
  const b = setup();
  t.after(b.cleanup);
  const moved = b.move(b.send().seq);
  recordHold(b.dir, "demo", thread, true, "後から指定", tty);
  assert.equal(await spawn(b), 1);
  const next = spawned(b, moved.requestSeq);
  assert.equal(next.view.deliveryHold?.origin, "human");
  assert.equal(next.view.deliveryHold?.reason, "後から指定");
  assert.equal(next.hold?.assurance, "tty");
  assert.equal(next.hold?.from, undefined);
  assert.deepEqual(next.hold?.inheritedFrom, {
    thread,
    seq: b.events().findLast((e) => e.kind === "delivery.hold" && e.thread === thread)!.seq,
  });
});

test("a hold lifted after the reroute request is not carried over", async (t) => {
  const b = setup();
  t.after(b.cleanup);
  recordHold(b.dir, "demo", thread, true, "画像を確認", tty);
  const moved = b.move(b.send().seq);
  recordHold(b.dir, "demo", thread, false, undefined, tty);
  assert.equal(await spawn(b), 1);
  const next = spawned(b, moved.requestSeq);
  assert.equal(next.view.deliveryHold, null);
  assert.equal(next.hold, undefined);
  const target = next.view.thread;
  const worker = { origin: "agent" as const, from: target, casmId: "worker", turn: 1 };
  const changes = holdEvents(b.events(), target, "再申請", worker);
  assert.deepEqual(changes.map((e) => e.kind), ["delivery.hold.refused"]);
  assert.match(String(changes[0]?.reason), /解除/);
});

test("a reason changed after the reroute request is the one carried over", async (t) => {
  const b = setup();
  t.after(b.cleanup);
  coordHold(b, "古い理由");
  const moved = b.move(b.send().seq);
  coordHold(b, "新しい理由");
  assert.equal(await spawn(b), 1);
  const next = spawned(b, moved.requestSeq);
  assert.equal(next.view.deliveryHold?.reason, "新しい理由");
  // The coordinator's hold stays the coordinator's.
  assert.equal(next.view.deliveryHold?.origin, "agent");
  assert.equal(next.hold?.from, "coord");
});

test("a handoff takes the source's current hold, else keeps the coordinator's own", async (t) => {
  const b = setup();
  t.after(b.cleanup);
  const request = (fields: Record<string, unknown> = {}) =>
    append(b.dir, "demo", {
      kind: "thread.requested",
      thread: "coord",
      origin: "agent",
      from: "coord",
      agent: "claude",
      title: "引き継ぎ",
      brief: "続きを頼む",
      mode: "read-only",
      handoffFrom: thread,
      ...fields,
    });
  b.setResult("ok");
  // The person holds the source after the request: the new thread is held in their name, though
  // the coordinator asked for its own hold.
  const own = request({ hold: true, holdReason: "調整役の理由" });
  recordHold(b.dir, "demo", thread, true, "本人の理由", tty);
  assert.equal(await spawn(b), 1);
  const first = spawned(b, own.seq);
  assert.equal(first.view.deliveryHold?.origin, "human");
  assert.equal(first.view.deliveryHold?.reason, "本人の理由");
  // The coordinator's own hold on a handoff is not a copy of the source's: asked while the source
  // is not held, holding and then lifting the source afterwards leaves it in place.
  recordHold(b.dir, "demo", thread, false, undefined, tty);
  const kept = request({ hold: true, holdReason: "調整役の理由" });
  recordHold(b.dir, "demo", thread, true, "後の指定", tty);
  recordHold(b.dir, "demo", thread, false, undefined, tty);
  assert.equal(await spawn(b), 1);
  const second = spawned(b, kept.seq);
  assert.equal(second.view.deliveryHold?.origin, "agent");
  assert.equal(second.view.deliveryHold?.reason, "調整役の理由");
  // Without a hold of its own, the handoff is not held once the source is lifted.
  const bare = request();
  assert.equal(await spawn(b), 1);
  const third = spawned(b, bare.seq);
  assert.equal(third.view.deliveryHold, null);
  assert.equal(holdReleased(b.events(), third.view.thread), true);
  await settle(b.dir);
});

test("immediate reroute launches even while source is waiting; old prompt cannot claim it", async (t) => {
  const b = setup();
  t.after(b.cleanup);
  const a = b.send();
  const before = threadView(b.dir, "demo", thread);
  const moved = controlQueue(
    b.dir,
    "demo",
    thread,
    { action: "reroute", seqs: [a.seq], waitDelivery: false },
    tty,
  );
  const { claimDelivery } = await import("../src/project/queue-control.ts");
  assert.equal(
    claimDelivery(b.dir, "demo", before, before.undelivered, {
      casmId: before.casmId!,
      turn: 1,
      prompt: "stale",
    }),
    undefined,
  );
  b.setResult("ok");
  assert.equal(await processRequests(b.dir, b.env, "demo", readConfig(b.dir, "demo")), 1);
  await settle(b.dir);
  const created = b.events().find((e) => e.requestSeq === moved.requestSeq)!;
  assert.equal(created.after, undefined);
  assert.match(readRecord(b.dir, String(created.casmId)).prompt, /追加 coord/);
});

test("claimed hook is reconciled before an approved delivery can see pending mail", async (t) => {
  const w = await fixture(t);
  w.approve(w.plan().id);
  const message = append(w.dir, "demo", {
    kind: "message",
    origin: "agent",
    thread: w.thread,
    from: "coord",
    text: "hook",
  });
  const claim = append(w.dir, "demo", {
    kind: "queue.claimed",
    origin: "hub",
    thread: w.thread,
    casmId: w.casmId,
    turn: 1,
    hook: true,
    seqs: [message.seq],
  });
  mkdirSync(steerDir(w.dir), { recursive: true });
  writeFileSync(
    steerInbox(w.dir, w.casmId) + ".ok.claimed",
    JSON.stringify({
      project: "demo",
      thread: w.thread,
      casmId: w.casmId,
      turn: 1,
      claim: claim.seq,
      seqs: [message.seq],
      text: "hook",
    }),
  );
  const { sweep } = await import("../src/project/hub.ts");
  await sweep(w.dir, w.env, "demo", { once: true, maxConcurrent: 0 });
  assert.equal(w.view().state, "done");
  assert.equal(w.events().filter((e) => e.kind === "delivered" && e.claim === claim.seq).length, 1);
});

for (const mode of ["manual", "auto"] as const)
  test(
    "direct " + mode + " rechecks mail after preparing the merge commit and resumes after reroute",
    async (t) => {
      const w = await fixture(t);
      const { join } = await import("node:path");
      const { policyOf, setPolicy } = await import("../src/project/store.ts");
      const { git } = await import("./helpers.ts");
      const config = readConfig(w.dir, "demo");
      setPolicy(w.dir, "demo", { ...policyOf(config), delivery: { mode, route: "direct" } }, tty, {
        ...config,
        policyRevision: config.policyRevision ?? 0,
      });
      if (mode === "manual") w.approve(w.plan().id);
      const shim = join(w.root, "inject");
      mkdirSync(shim);
      const input = join(shim, "input.mjs");
      writeFileSync(
        input,
        `import {recordMessage} from ${JSON.stringify(new URL("../src/project/human.ts", import.meta.url).href)};
 recordMessage(process.env.STATE_DIR,"demo",process.env.SOURCE,"followup",{assurance:"tty"});`,
      );
      writeFileSync(
        join(shim, "git"),
        `#!/bin/sh
if [ "$3" = commit-tree ]; then
  node "$INPUT" || exit 1
fi
exec /usr/bin/git "$@"
`,
        { mode: 0o755 },
      );
      w.run({ PATH: shim + ":" + w.bin, INPUT: input, STATE_DIR: w.dir, SOURCE: w.thread });
      assert.equal(w.view().delivery?.stage, "review", JSON.stringify(w.events().at(-1)));
      assert.equal(approvedDelivery(w.events(), w.thread), undefined);
      assert.equal(git(w.repo, "--git-dir=" + w.bare, "rev-parse", "trunk"), w.initial);
      const [msg] = w.view().undelivered;
      assert.equal(msg?.text, "followup");
      controlQueue(w.dir, "demo", w.thread, { action: "reroute", seqs: [msg!.seq] }, tty);
      if (mode === "manual") w.approve(w.plan().id);
      w.run();
      assert.equal(w.view().state, "done");
      assert.equal(git(w.repo, "--git-dir=" + w.bare, "rev-parse", "trunk^2"), w.tree.head);
      assert.equal(existsSync(join(w.bare, "calls")), false);
    },
  );
