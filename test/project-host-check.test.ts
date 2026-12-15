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
import { verifyOf, verifyWaitOf } from "../src/project/verify.ts";
import { processStart } from "../src/state.ts";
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
