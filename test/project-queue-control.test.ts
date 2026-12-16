import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changeMessage, claimDelivery, reconcileLaunches } from "../src/project/queue-control.ts";
import { recordMessage } from "../src/project/human.ts";
import { append, readEvents } from "../src/project/store.ts";
import { newThread, threadView } from "../src/project/thread.ts";
import { sweep } from "../src/project/hub.ts";
import { projectDiagnostics } from "../src/project/diagnostics.ts";
import { readRecord } from "../src/state.ts";
import { compactStep } from "../src/project/compact.ts";
import { collectClaims, retractStale, steerDir, steerInbox } from "../src/project/steer.ts";
import { readConfig } from "../src/project/store.ts";
import { git, until, IDENTITY } from "./helpers.ts";
import { projectBox, hubOnce, settle } from "./project-helpers.ts";

const owner = "test-owner";
const REPLY = '@casm {"kind":"reply","text":"了解"}';
const worker = "t-12345678";
for (const thread of ["coord", worker]) {
  for (const proxy of [false, true]) {
    test(`${thread} controls ${proxy ? "proxy" : "human"} reply under the project lock`, (t) => {
      const box = projectBox();
      t.after(box.cleanup);
      if (thread === worker)
        append(box.dir, "demo", {
          kind: "thread.created",
          origin: "human",
          thread,
          after: ["t-00000001"],
        });
      const paused = append(box.dir, "demo", {
        kind: thread === "coord" ? "coordinator.paused" : "thread.paused",
        origin: "hub",
        thread,
      });
      const msg = append(box.dir, "demo", {
        kind: "message",
        thread,
        origin: proxy ? "agent" : "human",
        vouched: proxy,
        replyTo: paused.seq,
        text: "original\nbody",
      });
      const act = (action: "withdraw" | "promote") =>
        changeMessage(box.dir, "demo", thread, msg.seq, action, owner);
      const view = () => threadView(box.dir, "demo", thread);
      const before = view();
      assert.equal(act("promote").message.seq, msg.seq);
      assert.throws(() => act("promote"), { exitCode: 4 });
      assert.equal(view().undelivered[0]?.interrupt, true);
      assert.equal(
        claimDelivery(box.dir, "demo", before, before.undelivered, {
          casmId: "target",
          turn: 1,
          prompt: "stale",
        }),
        undefined,
      );
      const promoted = view();
      assert.deepEqual(act("withdraw").draft, { thread, text: msg.text, replyTo: paused.seq });
      assert.throws(() => act("withdraw"), { exitCode: 4 });
      assert.equal(
        claimDelivery(box.dir, "demo", promoted, promoted.undelivered, {
          casmId: "target",
          turn: 1,
          prompt: "stale",
        }),
        undefined,
      );
      assert.deepEqual(view().undelivered, []);
      assert.ok(view().lastHumanSeq < msg.seq);
      if (thread === "coord") {
        assert.equal(projectDiagnostics(box.dir, "demo").coordinator.undelivered.total, 0);
      }
      assert.deepEqual(
        readEvents(box.dir, "demo")
          .filter((e) => e.about === msg.seq)
          .map((e) => [e.kind, e.by, e.assurance]),
        [
          ["message.promoted", owner, "tailnet"],
          ["message.withdrawn", owner, "tailnet"],
        ],
      );
    });
  }
}

test("a reserved wake conflicts, an unlaunched claim recovers, and a launched turn is reconciled once", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  // The coordinator answers, so a later wake could only come from redelivering the claim.
  box.setResult(REPLY);
  const msg = recordMessage(box.dir, "demo", "coord", "hello", { assurance: "tty" });
  const view = threadView(box.dir, "demo", "coord");
  const target = { casmId: "acac0000-0000-4000-8000-000000000001", turn: 1, prompt: "hello" };
  assert.ok(claimDelivery(box.dir, "demo", view, view.undelivered, target));
  for (const action of ["withdraw", "promote"] as const)
    assert.throws(() => changeMessage(box.dir, "demo", "coord", msg.seq, action, owner), {
      exitCode: 4,
    });
  assert.equal(claimDelivery(box.dir, "demo", view, view.undelivered, target), undefined);
  reconcileLaunches(box.dir, "demo");
  const casmId = "62878004-a72d-4cee-87e4-867c135d6f07";
  const claim = claimDelivery(box.dir, "demo", view, view.undelivered, { ...target, casmId })!;
  await newThread(box.dir, box.env, {
    project: "demo",
    role: "coordinator",
    origin: "hub",
    agent: "claude",
    casmId,
    brief: target.prompt,
  });
  await settle(box.dir);
  reconcileLaunches(box.dir, "demo");
  reconcileLaunches(box.dir, "demo");
  assert.equal(
    readEvents(box.dir, "demo").filter((e) => e.kind === "delivered" && e.claim === claim.seq)
      .length,
    1,
  );
  assert.deepEqual(threadView(box.dir, "demo", "coord").undelivered, []);
  assert.equal(await sweep(box.dir, box.env, "demo", hubOnce), 0);
  assert.throws(() => changeMessage(box.dir, "demo", "coord", msg.seq, "withdraw", owner), {
    exitCode: 4,
  });
});

test("compact cannot dispatch a withdrawn message from an earlier snapshot", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  recordMessage(box.dir, "demo", "coord", "start", { assurance: "tty" });
  await sweep(box.dir, box.env, "demo", hubOnce);
  await settle(box.dir);
  const msg = recordMessage(box.dir, "demo", "coord", "do not deliver", { assurance: "tty" });
  const coord = threadView(box.dir, "demo", "coord");
  append(box.dir, "demo", {
    kind: "compact.started",
    origin: "hub",
    thread: "coord",
    casmId: coord.casmId,
  });
  append(box.dir, "demo", {
    kind: "delivered",
    origin: "hub",
    thread: "coord",
    casmId: coord.casmId,
    turn: 1,
    compact: true,
    seqs: [],
  });
  changeMessage(box.dir, "demo", "coord", msg.seq, "withdraw", owner);
  assert.equal(
    await compactStep(box.dir, box.env, "demo", readConfig(box.dir, "demo"), [coord]),
    false,
  );
  assert.equal(
    await compactStep(box.dir, box.env, "demo", readConfig(box.dir, "demo"), [
      threadView(box.dir, "demo", "coord"),
    ]),
    true,
  );
  await settle(box.dir);
  const record = readRecord(box.dir, threadView(box.dir, "demo", "coord").casmId!);
  assert.ok(!record.prompt.includes("do not deliver"));
});

test("promotion interrupts and resumes the same worktree with promoted input first", async (t) => {
  const box = projectBox(IDENTITY);
  t.after(box.cleanup);
  const cli = join(box.bin, "claude.ts");
  const normal = readFileSync(cli, "utf8");
  writeFileSync(
    cli,
    `#!/usr/bin/env node
import {writeFileSync, writeSync} from "node:fs";
writeFileSync("partial.txt", "preserve");
writeSync(1, JSON.stringify({type:"system", subtype:"init", session_id:"native", tools:["Read"]})+"\\n");
setInterval(()=>{}, 2000);`,
  );
  const created = await newThread(box.dir, box.env, {
    project: "demo",
    origin: "human",
    agent: "claude",
    mode: "worktree",
    brief: "work",
  });
  await until(() => {
    const r = readRecord(box.dir, created.casmId);
    assert.equal(r.status, "running", r.reason ?? undefined);
    return r.nativeId === "native";
  }, 5000);
  writeFileSync(cli, normal);
  const thread = created.thread;
  const before = readRecord(box.dir, created.casmId);
  const earlier = recordMessage(box.dir, "demo", thread, "older", { assurance: "tty" });
  const msg = recordMessage(
    box.dir,
    "demo",
    thread,
    "priority",
    { assurance: "tty", by: owner },
    { replyTo: earlier.seq },
  );
  git(before.cwd, "switch", "--detach");
  assert.throws(() => changeMessage(box.dir, "demo", thread, msg.seq, "promote", owner), {
    exitCode: 4,
  });
  git(before.cwd, "switch", before.worktree!.branch);
  changeMessage(box.dir, "demo", thread, msg.seq, "promote", owner);
  await sweep(box.dir, box.env, "demo", hubOnce);
  await settle(box.dir);
  const after = readRecord(box.dir, created.casmId);
  assert.deepEqual(
    after.turns.map((turn) => turn.reason),
    ["interrupted", null],
  );
  assert.equal(after.worktree?.path, before.worktree?.path);
  assert.equal(after.worktree?.branch, before.worktree?.branch);
  assert.equal(readFileSync(join(after.cwd, "partial.txt"), "utf8"), "preserve");
  assert.ok(
    after.prompt.indexOf(`[seq ${msg.seq}]`) < after.prompt.indexOf(`[seq ${earlier.seq}]`),
  );
  assert.deepEqual(threadView(box.dir, "demo", thread).undelivered, []);
  assert.equal(
    readEvents(box.dir, "demo").filter(
      (e) => e.kind === "delivered" && (e.seqs as number[]).includes(msg.seq),
    ).length,
    1,
  );
});

test("an interrupted coordinator replays its first prompt once and delivers the promoted proxy reply", async (t) => {
  const box = projectBox(IDENTITY, { coordinator: "claude" });
  t.after(box.cleanup);
  // The replayed turn answers, so a later wake could only come from replaying it again.
  box.setResult(REPLY);
  const first = recordMessage(box.dir, "demo", "coord", "continue original investigation", {
    assurance: "tty",
  });
  await sweep(box.dir, { ...box.env, FAKE_MODE: "hang" }, "demo", hubOnce);
  const msg = append(box.dir, "demo", {
    kind: "message",
    origin: "agent",
    vouched: true,
    from: "codex",
    text: "priority reply",
    replyTo: first.seq,
    thread: "coord",
  });
  changeMessage(box.dir, "demo", "coord", msg.seq, "promote", owner);
  await sweep(box.dir, box.env, "demo", hubOnce);
  await settle(box.dir);
  const all = readEvents(box.dir, "demo");
  assert.ok(all.some((e) => e.kind === "turn.finished" && e.status === "interrupted"));
  const record = readRecord(box.dir, threadView(box.dir, "demo", "coord").casmId!);
  assert.equal(record.prompt.split("priority reply").length, 2);
  assert.match(record.prompt, /continue original investigation/);
  assert.equal(
    all.filter((e) => e.kind === "delivered" && (e.seqs as number[]).includes(msg.seq)).length,
    1,
  );
  assert.equal(await sweep(box.dir, box.env, "demo", hubOnce), 0);
  assert.throws(() => changeMessage(box.dir, "demo", "coord", first.seq, "withdraw", owner), {
    exitCode: 4,
  });
});

test("withdrawing the only human input restores the coordinator's pause", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  recordMessage(box.dir, "demo", "coord", "start", { assurance: "tty" });
  await sweep(box.dir, box.env, "demo", hubOnce);
  await settle(box.dir);
  append(box.dir, "demo", { kind: "coordinator.paused", origin: "hub", thread: "coord" });
  const msg = recordMessage(box.dir, "demo", "coord", "transient", { assurance: "tty" });
  assert.notEqual(threadView(box.dir, "demo", "coord").state, "paused");
  changeMessage(box.dir, "demo", "coord", msg.seq, "withdraw", owner);
  assert.equal(threadView(box.dir, "demo", "coord").state, "paused");
});

for (const kind of ["thread.closed", "thread.failed"]) {
  test(kind + " refuses both controls", (t) => {
    const box = projectBox();
    t.after(box.cleanup);
    append(box.dir, "demo", { kind: "thread.created", origin: "human", thread: worker });
    const msg = recordMessage(box.dir, "demo", worker, "pending", { assurance: "tty" });
    append(box.dir, "demo", { kind, origin: "hub", thread: worker });
    for (const action of ["promote", "withdraw"] as const)
      assert.throws(() => changeMessage(box.dir, "demo", worker, msg.seq, action, owner), {
        exitCode: 4,
      });
  });
}

test("both legacy and reserved hook inboxes conflict until the hub reconciles the rename", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const casmId = "62878004-a72d-4cee-87e4-867c135d6f07";
  append(box.dir, "demo", { kind: "thread.created", origin: "hub", thread: worker, casmId });
  const msg = recordMessage(box.dir, "demo", worker, "pending hook", { assurance: "tty" });
  mkdirSync(steerDir(box.dir), { recursive: true });
  const path = steerInbox(box.dir, casmId);
  const payload = {
    project: "demo",
    thread: worker,
    casmId,
    turn: 1,
    seqs: [msg.seq],
    text: "pending hook",
  };
  writeFileSync(path, JSON.stringify(payload));
  const withdraw = () => changeMessage(box.dir, "demo", worker, msg.seq, "withdraw", owner);
  assert.throws(withdraw, { exitCode: 4 });
  renameSync(path, path + ".old.claimed");
  assert.throws(withdraw, { exitCode: 4 });
  collectClaims(box.dir, "demo");
  assert.throws(withdraw, { exitCode: 4 });
  const second = recordMessage(box.dir, "demo", worker, "unpublished", { assurance: "tty" });
  const view = threadView(box.dir, "demo", worker);
  const claim = claimDelivery(box.dir, "demo", view, view.undelivered, {
    casmId,
    turn: 1,
    hook: true,
  });
  assert.ok(claim);
  assert.throws(() => changeMessage(box.dir, "demo", worker, second.seq, "withdraw", owner), {
    exitCode: 4,
  });
  // Kill the hub between reserving the batch and publishing the file.
  retractStale(box.dir, "demo", () => null);
  assert.equal(
    changeMessage(box.dir, "demo", worker, second.seq, "withdraw", owner).draft?.text,
    "unpublished",
  );
});
