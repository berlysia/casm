// Host checks run one at a time so that a crowded host does not fail tests that rely on timing.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runHub } from "../src/project/hub.ts";
import {
  HOST_CHECK_WAIT,
  hostCheckGate,
  hostCheckKey,
  hostCheckStarted,
  resetHostCheckQueue,
} from "../src/project/host-check.ts";
import { diagnoseProject } from "../src/project/diagnostics.ts";
import {
  append,
  initProject,
  projectPath,
  readConfig,
  readEvents,
  type Event,
} from "../src/project/store.ts";
import { allThreads, newThread, threadView } from "../src/project/thread.ts";
import { verifyOf, verifyPriorityOf, verifyWaitOf } from "../src/project/verify.ts";
import { deliverySummary } from "../src/project/coordinator.ts";
import { ingestTurn } from "../src/project/ingest.ts";
import { check } from "../src/project/protocol.ts";
import { requireRecord } from "../src/run.ts";
import { processStart, saveRecord } from "../src/state.ts";
import { parentRecord } from "./helpers.ts";
import { hubOnce, projectBox, settle } from "./project-helpers.ts";

const IDENTITY = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
Object.assign(process.env, IDENTITY);

// Another project's check, held by this live test process.
function occupy(dir: string, repo: string): Event {
  initProject(dir, { name: "other", repo });
  return append(dir, "other", {
    kind: "verify.started",
    origin: "hub",
    thread: "coord",
    about: "t-elsewhere",
    commit: "0".repeat(40),
    command: "sleep",
    commandKey: '["sleep"]',
    holdForReview: false,
    pid: process.pid,
    pidStart: processStart(process.pid),
  });
}

function release(dir: string, started: Event) {
  append(dir, "other", {
    kind: "verify.finished",
    origin: "hub",
    thread: "coord",
    about: "t-elsewhere",
    started: started.seq,
    ok: true,
    exitCode: 0,
  });
}

test("a review check waits while another project's check runs, and says why", async () => {
  resetHostCheckQueue();
  const box = projectBox();
  try {
    const path = join(projectPath(box.dir, "demo"), "project.json");
    writeFileSync(
      path,
      JSON.stringify({
        ...JSON.parse(readFileSync(path, "utf8")),
        verify: { command: [process.execPath, "-e", "process.stdout.write('ok')"] },
      }),
    );
    box.setResult('終えた\n@casm {"kind":"state","state":"review_ready"}');
    const { thread } = await newThread(
      box.dir,
      { ...box.env, ...IDENTITY, FAKE_WRITE: "out.txt" },
      { project: "demo", agent: "codex", brief: "書いて", origin: "human", mode: "worktree" },
    );
    await settle(box.dir);
    assert.equal(threadView(box.dir, "demo", thread).state, "review_ready");
    const busy = occupy(box.dir, box.repo);

    await runHub(box.dir, box.env, hubOnce);
    await runHub(box.dir, box.env, hubOnce);
    let events = readEvents(box.dir, "demo");
    assert.equal(events.filter((e) => e.kind === "verify.started").length, 0);
    // One record per wait, not one per sweep.
    assert.equal(events.filter((e) => e.kind === "verify.waiting").length, 1);
    assert.equal(verifyWaitOf(events, thread)?.reason, HOST_CHECK_WAIT);
    assert.equal(verifyOf(events, thread), null);
    // The list says why, and the coordinator gets no report before the check.
    const block = diagnoseProject(
      readConfig(box.dir, "demo"),
      events,
      allThreads(box.dir, "demo"),
      { running: true, ssh: null, maxConcurrent: 3, activeCount: 0, activeWorkers: [] },
    ).threads[thread]?.block;
    assert.equal(block?.kind, "verify_waiting");
    assert.equal(events.some((e) => e.kind === "report"), false);

    release(box.dir, busy);
    await runHub(box.dir, box.env, hubOnce);
    for (let i = 0; i < 300 && verifyOf(readEvents(box.dir, "demo"), thread)?.state !== "passed"; i++)
      await delay(20);
    events = readEvents(box.dir, "demo");
    assert.equal(verifyOf(events, thread)?.state, "passed");
    assert.equal(verifyWaitOf(events, thread), null);
  } finally {
    box.cleanup();
  }
});

test("approved deliveries go first, then the earliest waiter; a forgotten waiter stops blocking", () => {
  resetHostCheckQueue();
  const box = projectBox();
  try {
    const dir = box.dir;
    const review = hostCheckKey(dir, "demo", "t-a", "review");
    const preview = hostCheckKey(dir, "other", "t-b", "preview");
    const approved = hostCheckKey(dir, "other", "t-c", "approved");
    const busy = occupy(dir, box.repo);
    // Everyone waits while a check runs anywhere on the host.
    assert.equal(hostCheckGate(dir, review, "review", 1000), HOST_CHECK_WAIT);
    assert.equal(hostCheckGate(dir, preview, "preview", 2000), HOST_CHECK_WAIT);
    release(dir, busy);
    // The earlier review goes before the later preview.
    assert.equal(hostCheckGate(dir, preview, "preview", 3000), HOST_CHECK_WAIT);
    assert.equal(hostCheckGate(dir, approved, "approved", 3000), null);
    // Until the approved delivery starts, the others keep waiting behind it.
    assert.equal(hostCheckGate(dir, review, "review", 3000), HOST_CHECK_WAIT);
    hostCheckStarted(approved);
    assert.equal(hostCheckGate(dir, review, "review", 3000), null);
    hostCheckStarted(review);
    assert.equal(hostCheckGate(dir, preview, "preview", 3000), null);
    // A waiter the hub no longer asks about does not hold the slot forever.
    resetHostCheckQueue();
    assert.equal(hostCheckGate(dir, approved, "approved", 0), null);
    assert.equal(hostCheckGate(dir, review, "review", 60_000), HOST_CHECK_WAIT);
    assert.equal(hostCheckGate(dir, review, "review", 200_000), null);
  } finally {
    box.cleanup();
  }
});

test("a delivery check does not start while a preview runs in another project", () => {
  resetHostCheckQueue();
  const box = projectBox();
  try {
    initProject(box.dir, { name: "other", repo: box.repo });
    const preview = append(box.dir, "other", {
      kind: "preview.started",
      origin: "hub",
      thread: "t-shooting",
      request: 1,
      commit: "0".repeat(40),
      commandKey: '["shoot"]',
      pid: process.pid,
      pidStart: processStart(process.pid),
    });
    const key = hostCheckKey(box.dir, "demo", "t-a", "approved");
    assert.equal(hostCheckGate(box.dir, key, "approved"), HOST_CHECK_WAIT);
    append(box.dir, "other", {
      kind: "preview.finished",
      origin: "hub",
      thread: "t-shooting",
      request: preview.request,
      ok: false,
      reason: "done",
    });
    assert.equal(hostCheckGate(box.dir, key, "approved"), null);
  } finally {
    box.cleanup();
  }
});

test("a waiter that stopped asking keeps its ledger place; the coordinator's pick goes after approved", () => {
  resetHostCheckQueue();
  const box = projectBox();
  try {
    const dir = box.dir;
    const early = hostCheckKey(dir, "demo", "t-a", "review");
    const late = hostCheckKey(dir, "other", "t-b", "review");
    // t-a went back to work for longer than the hub remembers; t-b asked meanwhile.
    assert.equal(hostCheckGate(dir, early, "review", 1000), null);
    assert.equal(hostCheckGate(dir, late, "review", 200_000, { since: 50_000 }), null);
    // t-a asks again: its wait opened at 1000 in the ledger, so it goes first.
    assert.equal(hostCheckGate(dir, early, "review", 200_001, { since: 1000 }), null);
    assert.equal(hostCheckGate(dir, late, "review", 200_002, { since: 50_000 }), HOST_CHECK_WAIT);
    // The coordinator moves t-b to the front.
    assert.equal(
      hostCheckGate(dir, late, "review", 200_003, { since: 50_000, first: 199_000 }),
      null,
    );
    assert.equal(hostCheckGate(dir, early, "review", 200_004, { since: 1000 }), HOST_CHECK_WAIT);
    // An approved delivery still goes before the pick; a preview cannot be picked.
    const approved = hostCheckKey(dir, "demo", "t-c", "approved");
    assert.equal(hostCheckGate(dir, approved, "approved", 200_005, { since: 200_005 }), null);
    assert.equal(
      hostCheckGate(dir, late, "review", 200_006, { since: 50_000, first: 199_000 }),
      HOST_CHECK_WAIT,
    );
    const preview = hostCheckKey(dir, "demo", "t-d", "preview");
    hostCheckStarted(approved);
    assert.equal(hostCheckGate(dir, preview, "preview", 200_007, { first: 0 }), HOST_CHECK_WAIT);
    // Two picks in different projects: the earlier pick first.
    const other = hostCheckKey(dir, "third", "t-e", "review");
    assert.equal(
      hostCheckGate(dir, other, "review", 200_008, { since: 0, first: 199_500 }),
      HOST_CHECK_WAIT,
    );
    assert.equal(
      hostCheckGate(dir, late, "review", 200_009, { since: 50_000, first: 199_000 }),
      null,
    );
  } finally {
    box.cleanup();
  }
});

// A demo thread that is review_ready while another project's check holds the slot, with its
// wait recorded in the ledger.
async function waitingThread(
  box: ReturnType<typeof projectBox>,
  verify: { command: string[]; timeoutSec?: number } = {
    command: [process.execPath, "-e", "process.stdout.write('ok')"],
  },
) {
  const path = join(projectPath(box.dir, "demo"), "project.json");
  writeFileSync(
    path,
    JSON.stringify({
      ...JSON.parse(readFileSync(path, "utf8")),
      verify,
    }),
  );
  box.setResult('終えた\n@casm {"kind":"state","state":"review_ready"}');
  const { thread } = await newThread(
    box.dir,
    { ...box.env, ...IDENTITY, FAKE_WRITE: "out.txt" },
    { project: "demo", agent: "codex", brief: "書いて", origin: "human", mode: "worktree" },
  );
  await settle(box.dir);
  const busy = occupy(box.dir, box.repo);
  await runHub(box.dir, box.env, hubOnce);
  assert.equal(verifyWaitOf(readEvents(box.dir, "demo"), thread)?.reason, HOST_CHECK_WAIT);
  return { thread, busy };
}

async function waitStarted(dir: string, thread: string) {
  for (let i = 0; i < 300 && verifyOf(readEvents(dir, "demo"), thread) === null; i++)
    await delay(20);
  return verifyOf(readEvents(dir, "demo"), thread);
}

test("a review check forgotten by the hub takes its ledger place back from a later waiter", async () => {
  resetHostCheckQueue();
  const box = projectBox();
  try {
    const { thread, busy } = await waitingThread(box);
    // The hub forgot the waiter (it went back to work, or the hub restarted), and another
    // project's check began waiting after it.
    resetHostCheckQueue();
    const later = hostCheckKey(box.dir, "other", "t-later", "review");
    assert.equal(hostCheckGate(box.dir, later, "review"), HOST_CHECK_WAIT);
    release(box.dir, busy);
    await runHub(box.dir, box.env, hubOnce);
    assert.notEqual(await waitStarted(box.dir, thread), null);
    // One wait record for the whole wait.
    const events = readEvents(box.dir, "demo");
    assert.equal(events.filter((e) => e.kind === "verify.waiting").length, 1);
  } finally {
    box.cleanup();
  }
});

test("the coordinator moves one review check to the front with a reason", async (t) => {
  resetHostCheckQueue();
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  // Keep the check running between reading its state and ingesting the second request.
  const gate = join(box.root, "release");
  const { thread, busy } = await waitingThread(box, {
    command: [
      process.execPath,
      "-e",
      `setInterval(() => {
        if (require("node:fs").existsSync(${JSON.stringify(gate)})) process.exit(0);
      }, 20)`,
    ],
    timeoutSec: 10,
  });
  const handle = parentRecord(dir, null);
  const coord = requireRecord(dir, handle);
  coord.project = { name: "demo", thread: "coord", role: "coordinator" };
  coord.nativeId = coord.casmId;
  coord.cwd = box.repo;
  append(dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: "coord",
    role: "coordinator",
    handle,
    casmId: coord.casmId,
  });
  saveRecord(dir, coord);
  const run = (...protos: object[]) => {
    const from = readEvents(dir, "demo").at(-1)!.seq;
    assert.ok(
      ingestTurn(
        dir,
        coord,
        protos.map((p) => "@casm " + JSON.stringify(p)).join("\n"),
        "done",
        null,
        false,
      ).ok,
    );
    return readEvents(dir, "demo").filter(
      (e) => e.seq > from && (e.kind === "protocol.rejected" || e.kind === "verify.prioritize"),
    );
  };
  assert.equal(typeof check({ kind: "verify.prioritize", thread, reason: " " }, "coordinator"), "string");
  assert.equal(typeof check({ kind: "verify.prioritize", thread, reason: "急ぎ" }, "thread"), "string");
  const [unknown] = run({ kind: "verify.prioritize", thread: "t-00000000", reason: "急ぎ" });
  assert.equal(unknown?.kind, "protocol.rejected");
  // An earlier waiter elsewhere would go first.
  const earlier = hostCheckKey(dir, "other", "t-earlier", "review");
  assert.equal(hostCheckGate(dir, earlier, "review", Date.now(), { since: 0 }), HOST_CHECK_WAIT);
  const [picked] = run({ kind: "verify.prioritize", thread, reason: "本人が急いでいる" });
  assert.equal(picked?.kind, "verify.prioritize");
  assert.equal(picked?.reason, "本人が急いでいる");
  let events = readEvents(dir, "demo");
  assert.equal(verifyPriorityOf(events)?.thread, thread);
  assert.match(deliverySummary(dir, "demo"), new RegExp(`${thread} ホスト検査の順番待ち.* 先頭に回し中`));
  release(dir, busy);
  try {
    // The synthetic coordinator above takes its turns through ingestTurn, not a CLI.
    await runHub(dir, box.env, { ...hubOnce, maxCoordinators: 0 });
    assert.equal((await waitStarted(dir, thread))?.state, "running");
    // The pick ends once its check starts, and a running check cannot be picked.
    events = readEvents(dir, "demo");
    assert.equal(verifyPriorityOf(events), null);
    const [busyPick] = run({ kind: "verify.prioritize", thread, reason: "急ぎ" });
    assert.equal(busyPick?.kind, "protocol.rejected");
    assert.match(String(busyPick.reason), /検査はすでに動いています/);
  } finally {
    writeFileSync(gate, "");
  }
  const state = () => verifyOf(readEvents(dir, "demo"), thread)?.state;
  for (let i = 0; i < 300 && state() === "running"; i++) await delay(20);
  assert.equal(state(), "passed");
});
