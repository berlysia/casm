import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync, renameSync } from "node:fs";
import { test } from "node:test";
import { cliPath } from "../src/proc.ts";
import { resume } from "../src/run.ts";
import { claimDelivery } from "../src/project/queue-control.ts";
import { projectDiagnostics } from "../src/project/diagnostics.ts";
import { runHub } from "../src/project/hub.ts";
import { answer, send, say } from "../src/project/human.ts";
import { schedule, activeSlots, limits, selectSlot } from "../src/project/scheduler.ts";
import {
  append,
  readEvents,
  initProject,
  policyOf,
  readConfig,
  setPolicy,
} from "../src/project/store.ts";
import { newThread, threadView } from "../src/project/thread.ts";
import { until } from "./helpers.ts";
import { human, projectBox, settle } from "./project-helpers.ts";

const options = { once: true, maxConcurrent: 1 };
const line = (o: object) => "@casm " + JSON.stringify(o);
const blocked = line({ kind: "state", state: "blocked", reason: "確認" });
const ask = line({
  kind: "ask",
  question: "どちら",
  options: [
    { label: "A", consequence: "a" },
    { label: "B", consequence: "b" },
  ],
  recommended: 0,
  irreversible: true,
});
const worker = {
  project: "demo",
  agent: "codex",
  origin: "human",
  mode: "read-only",
  brief: "work",
} as const;

test("round robin rotates the first project and promotes old work without giving it the reserve", () => {
  const now = Date.now();
  const fresh = new Date(now).toISOString();
  const old = new Date(now - 301000).toISOString();
  const jobs = ["a", "a", "b", "c", "b"].map((project) => ({
    project,
    at: fresh,
    priority: "work" as const,
  }));
  assert.deepEqual(
    schedule(jobs, new Map([["work", "a"]]), now).map((j) => j.project),
    ["b", "c", "a", "b", "a"],
  );
  assert.deepEqual(
    schedule(
      [
        { project: "a", at: fresh, priority: "message" },
        { project: "b", at: fresh, priority: "answer" },
        { project: "c", at: old, priority: "work" },
        { project: "d", at: fresh, priority: "coordinator" },
      ],
      new Map(),
      now,
    ).map((j) => j.project),
    ["d", "c", "b", "a"],
  );
  const slots = {
    work: { active: 1, limit: 1 },
    human: { active: 0, limit: 1 },
    coordinator: { active: 1, limit: 1 },
  };
  assert.equal(selectSlot(slots, "work"), null);
  assert.equal(selectSlot(slots, "answer"), "human");
  assert.equal(selectSlot(slots, "coordinator"), null);
});

test("only a rejected ask needs human follow-up when the wait is unspecified", async (t) => {
  const b = projectBox();
  t.after(b.cleanup);
  for (const invalid of [false, true]) {
    b.setResult(invalid ? line({ kind: "ask", question: "?" }) + "\n" + blocked : blocked);
    const { thread } = await newThread(b.dir, b.env, worker);
    await settle(b.dir);
    assert.equal(threadView(b.dir, "demo", thread).state, "blocked");
    const display = projectDiagnostics(b.dir, "demo").threads[thread]!.display!;
    assert.equal(display.state, invalid ? "no_question" : "unknown_wait");
    assert.equal(display.action, invalid ? "send_to_resume" : "start_hub");
    assert.equal(display.reason, invalid ? "protocol_rejected" : "hub_stopped");
    assert.equal(!!display.rejection, invalid);
  }
});

test("full work pool still gates and refuses requests and caps coordinators across projects", async (t) => {
  const b = projectBox();
  t.after(b.cleanup);
  const hold = b.resultFile + ".hold";
  writeFileSync(hold, "");
  const env = { ...b.env, FAKE_HOLD_FILE: hold };
  b.setResult("ok");
  initProject(b.dir, { name: "other", repo: b.repo });
  const config = readConfig(b.dir, "demo");
  setPolicy(
    b.dir,
    "demo",
    { ...policyOf(config), spawnPolicy: "manual" },
    { assurance: "tty" },
    { ...config, policyRevision: 0 },
  );
  try {
    await newThread(b.dir, env, worker);
    for (const project of ["demo", "other"]) say(b.dir, project, "go", {}, human, false);
    for (const agent of ["codex", "invalid", "codex"])
      append(b.dir, "demo", {
        kind: "thread.requested",
        thread: "coord",
        origin: "agent",
        agent,
        title: "title",
        brief: "request",
      });
    const run = () => runHub(b.dir, env, { ...options, maxCoordinators: 1 });
    await run();
    await run();
    const events = readEvents(b.dir, "demo");
    assert.equal(events.filter((e) => e.kind === "ask").length, 2);
    assert.equal(events.filter((e) => e.kind === "thread.refused").length, 1);
    assert.equal(activeSlots(b.dir, limits(options)).slots.coordinator.active, 1);
  } finally {
    renameSync(hold, hold + ".released");
    await settle(b.dir);
  }
});

test("SIGKILL just after answer resume preserves the reserve and queued follow-up across restart", async (t) => {
  const b = projectBox();
  t.after(b.cleanup);
  b.setResult(ask + "\n" + blocked);
  const first = await newThread(b.dir, b.env, worker);
  await settle(b.dir);
  b.setResult(line({ kind: "state", state: "review_ready", reason: "review" }));
  const second = await newThread(b.dir, b.env, worker);
  await settle(b.dir);
  const diagnostic = () => projectDiagnostics(b.dir, "demo");
  const card = diagnostic().threads[first.thread]!.display!;
  assert.equal(card.state, "awaiting_answer");
  const follow = send(b.dir, "demo", second.thread, "again", {}, human, false);
  answer(b.dir, "demo", card.cardId!, "1", {}, human);
  for (const id of [first.thread, second.thread])
    assert.equal(diagnostic().threads[id]!.display?.state, "resume_pending");
  const hold = b.resultFile + ".hold";
  const workHold = hold + ".work";
  writeFileSync(hold, "");
  writeFileSync(workHold, "");
  const env = { ...b.env, FAKE_HOLD_FILE: hold };
  const events = () => readEvents(b.dir, "demo");
  const request = () =>
    append(b.dir, "demo", {
      kind: "thread.requested",
      thread: "coord",
      origin: "agent",
      agent: "codex",
      title: "new",
      brief: "new",
      mode: "read-only",
    });
  b.setResult("ok");
  try {
    await newThread(b.dir, { ...b.env, FAKE_HOLD_FILE: workHold }, worker);
    request();
    await runHub(b.dir, env, { ...options, maxHuman: 0 });
    assert.equal(
      events().some((e) => e.kind === "delivered"),
      false,
    );
    const hub = spawn(process.execPath, [cliPath, "hub", "run", "--max-concurrent", "1"], {
      env,
      stdio: "ignore",
    });
    const exit = once(hub, "exit");
    try {
      await until(() => b.logs().length === 4, 5000);
      assert.equal(diagnostic().hub.slots?.human.active, 1);
      assert.equal(diagnostic().threads[second.thread]!.display?.reason, "concurrency_full");
    } finally {
      hub.kill("SIGKILL");
      await exit;
    }
    request();
    await runHub(b.dir, env, options);
    const { slots, workers } = activeSlots(b.dir, limits(options));
    assert.equal(slots.work.active, 1);
    assert.equal(slots.human.active, 1);
    assert.equal(workers.find((w) => w.slot === "human")?.thread, first.thread);
    assert.equal(
      selectSlot(
        { ...slots, human: { active: 1, limit: 0 }, work: { active: 0, limit: 1 } },
        "work",
      ),
      null,
    );
    assert.equal(
      events().some((e) => e.kind === "thread.closed" || e.kind === "delivery.approved"),
      false,
    );
    renameSync(hold, hold + ".released");
    await until(() => threadView(b.dir, "demo", first.thread).state !== "working", 5000);
    request();
    await runHub(b.dir, b.env, options);
    await until(() => threadView(b.dir, "demo", second.thread).state !== "working", 5000);
    await runHub(b.dir, b.env, options);
    assert.equal(
      events().filter((e) => e.kind === "delivered" && e.thread === first.thread).length,
      1,
    );
    assert.equal(
      events().filter((e) => e.kind === "delivered" && (e.seqs as number[]).includes(follow.seq))
        .length,
      1,
    );
    assert.equal(
      events().some((e) => e.kind === "thread.created" && e.requestSeq !== undefined),
      false,
    );
  } finally {
    renameSync(workHold, workHold + ".released");
    await settle(b.dir, 15000);
  }
});

test("a live Hub alternates projects when only one new worker fits", async (t) => {
  const b = projectBox({ FAKE_DELAY_MS: "200" });
  t.after(b.cleanup);
  initProject(b.dir, { name: "other", repo: b.repo });
  b.setResult("ok");
  for (const project of ["demo", "other"]) {
    for (let i = 0; i < 2; i++)
      append(b.dir, project, {
        kind: "thread.requested",
        origin: "agent",
        thread: "coord",
        agent: "codex",
        mode: "read-only",
        title: project + i,
        brief: project + i,
      });
  }
  const hub = spawn(process.execPath, [cliPath, "hub", "run", "--max-concurrent", "1"], {
    env: b.env,
    stdio: "ignore",
  });
  const exit = once(hub, "exit");
  try {
    await until(() => b.logs().length === 4, 10000);
    assert.deepEqual(
      b.logs().map((log) => log.args.at(-1)),
      ["demo0", "other0", "demo1", "other1"],
    );
  } finally {
    hub.kill("SIGTERM");
    await exit;
    await settle(b.dir);
  }
});

test("a worker launched before the Hub could confirm delivery keeps its slot and receives the input once", async (t) => {
  const b = projectBox();
  t.after(b.cleanup);
  b.setResult(blocked);
  const { thread, casmId, handle } = await newThread(b.dir, b.env, worker);
  await settle(b.dir);
  const message = send(b.dir, "demo", thread, "retry", {}, human, false);
  const view = threadView(b.dir, "demo", thread);
  const prompt = "retry";
  const claim = claimDelivery(b.dir, "demo", view, view.undelivered, {
    casmId,
    turn: 2,
    prompt,
    slot: "human",
  });
  assert.ok(claim);
  const hold = b.resultFile + ".hold";
  writeFileSync(hold, "");
  try {
    await resume(handle, prompt, 1800, { ...b.env, FAKE_HOLD_FILE: hold }, b.dir, undefined, true);
    // Simulate loss of the Hub between resume and finishClaim.
    assert.equal(activeSlots(b.dir, limits(options)).slots.human.active, 1);
    await runHub(b.dir, b.env, options);
    assert.equal(activeSlots(b.dir, limits(options)).slots.human.active, 1);
  } finally {
    renameSync(hold, hold + ".released");
    await settle(b.dir);
  }
  await runHub(b.dir, b.env, options);
  await runHub(b.dir, b.env, options);
  const delivered = readEvents(b.dir, "demo").filter(
    (e) => e.kind === "delivered" && e.thread === thread,
  );
  assert.deepEqual(
    delivered.map((e) => e.seqs),
    [[message.seq]],
  );
  assert.equal(b.logs().length, 2);
});
