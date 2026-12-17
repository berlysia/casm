import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cancel, start, resume, sessions, status, wait } from "../src/run.ts";
import { signalGroup } from "../src/proc.ts";
import { findRecord, processStart, readRecord, saveRecord } from "../src/state.ts";
import { cli, sandbox, until } from "./helpers.ts";

test(
  "spawn and resume preserve record and both handle aliases; environment propagates",
  { timeout: 20000 },
  async () => {
    const box = sandbox({ CASM_SELF: "codex:parent", CASM_DEPTH: "1" });
    try {
      const first = await start(
        { agent: "codex", prompt: "one;\ntwo", cwd: box.root, model: "m1" },
        box.env,
        box.dir,
      );
      assert.equal(first.status, "done");
      assert.equal(first.result, "one;\ntwo");
      const log = box.logs()[0]!;
      assert.match(log.self, /^codex:casm-[0-9a-f-]{36}$/);
      assert.equal(log.parent, "codex:parent");
      assert.equal(log.depth, "2");
      assert.deepEqual(log.pedum, {
        self: log.self,
        parent: log.parent,
        depth: log.depth,
        boardAccess: "none",
      });
      assert.equal(log.cwd, box.root);
      assert(log.args.includes("m1"));
      const second = await resume(
        first.aliases[0]!,
        "second",
        1,
        { ...box.env, PEDUM_DEPTH: "0", PEDUM_SELF: "claude:new", PEDUM_PARENT: "stale" },
        box.dir,
      );
      assert.equal(second.casmId, first.casmId);
      assert.equal(second.turns.length, 2);
      assert.equal(second.result, "second");
      assert.deepEqual(status("codex:native-test", box.dir), status(first.aliases[0]!, box.dir));
      const resumed = box.logs()[1]!;
      assert.equal(resumed.args[1], "resume");
      assert.equal(resumed.pedum.self, resumed.self);
      assert.equal(resumed.pedum.parent, "codex:parent");
      assert.equal(resumed.parent, "codex:parent");
      assert.equal(resumed.depth, "2");
      assert.equal(resumed.pedum.depth, "2");
    } finally {
      box.cleanup();
    }
  },
);
test("an old launcher between new workers cannot enable a third generation", async (t) => {
  const box = sandbox();
  t.after(box.cleanup);
  await start({ agent: "claude", prompt: "first", cwd: box.root }, box.env, box.dir);
  const first = box.logs()[0]!;
  // Simulate the pre-PR launcher: it overwrites only CASM_* in the inherited environment.
  const child = {
    ...box.env,
    PEDUM_SELF: first.pedum.self,
    PEDUM_DEPTH: first.pedum.depth,
    CASM_PARENT: first.self,
    CASM_SELF: "codex:second",
    CASM_DEPTH: "2",
  };
  const who = await cli(child, ["whoami"]);
  assert.equal(who.code, 0, who.stderr);
  assert.match(who.stdout, /codex:second/);
  const spawn = ["spawn", "claude", "--read-only", "--", "third"];
  const grandchild = await cli(child, spawn);
  assert.equal(grandchild.code, 6, grandchild.stderr);
  assert.match(grandchild.stderr, /CASM_DEPTH 2 >= CASM_MAX_DEPTH 2/);
  for (const limits of [
    { CASM_MAX_DEPTH: "2", PEDUM_MAX_DEPTH: "3" },
    { CASM_MAX_DEPTH: "3", PEDUM_MAX_DEPTH: "2" },
    { CASM_MAX_DEPTH: "bad", PEDUM_MAX_DEPTH: "3" },
  ]) {
    const result = await cli({ ...child, ...limits }, spawn);
    assert.equal(result.code, 6, result.stderr);
  }
  assert.equal(box.logs().length, 1);
});

test("background wait resolves native alias and preserves record", { timeout: 20000 }, async () => {
  const box = sandbox({ FAKE_DELAY_MS: "40" });
  try {
    const running = await start(
      { agent: "claude", prompt: "hello", background: true },
      box.env,
      box.dir,
    );
    assert.equal(running.status, "running");
    assert.equal(running.nativeId, null);
    const complete = await wait(running.aliases[0]!, 5, box.dir);
    assert.equal(complete.exitCode, 0);
    assert.equal(complete.record.result, "hello");
    assert.equal(findRecord(box.dir, "claude:native-test")!.casmId, running.casmId);
  } finally {
    box.cleanup();
  }
});
test(
  "killed supervisor and PID reuse become orphaned via status/ls/wait",
  { timeout: 20000 },
  async () => {
    const box = sandbox({ FAKE_MODE: "hang" });
    let group: number | null = null;
    try {
      const first = await start(
        { agent: "claude", prompt: "hang", background: true },
        box.env,
        box.dir,
      );
      group = first.pid;
      process.kill(first.pid!, "SIGKILL");
      await until(() => processStart(first.pid!) === null);
      assert.equal(status(first.aliases[0]!, box.dir).reason, "orphaned");
      signalGroup(first.pid!, "SIGKILL");
      group = null;
      const second = await start(
        { agent: "codex", prompt: "hang", background: true },
        box.env,
        box.dir,
      );
      group = second.pid;
      saveRecord(box.dir, {
        ...readRecord(box.dir, second.casmId),
        pid: process.pid,
        processStart: "different-start",
      });
      // A reused PID shows in the session lock too: its owner is the same dead supervisor. A lock
      // held by a live owner means the supervisor still runs, and the record is left alone.
      for (const name of readdirSync(box.dir).filter((entry) => entry.startsWith("lock-"))) {
        const path = join(box.dir, name);
        const owner = JSON.parse(readFileSync(path, "utf8")) as { pid: number };
        if (owner.pid === second.pid)
          writeFileSync(
            path,
            JSON.stringify({ ...owner, pid: process.pid, start: "different-start" }),
          );
      }
      assert.equal(
        sessions(box.dir).find((item) => item.casmId === second.casmId)!.reason,
        "orphaned",
      );
      assert.equal((await wait(second.aliases[0]!, 5, box.dir)).exitCode, 1);
    } finally {
      if (group !== null) signalGroup(group, "SIGKILL");
      box.cleanup();
    }
  },
);
test("depth limit and --write prevent launch", async () => {
  const box = sandbox({ CASM_DEPTH: "2" });
  try {
    await assert.rejects(start({ agent: "claude", prompt: "no" }, box.env, box.dir), {
      exitCode: 6,
    });
    await assert.rejects(
      start(
        { agent: "claude", prompt: "no" },
        { ...box.env, PEDUM_DEPTH: "1", CASM_MAX_DEPTH: "1" },
        box.dir,
      ),
      { exitCode: 6 },
    );
    await assert.rejects(
      start(
        { agent: "claude", prompt: "no", write: true, cwd: box.root },
        { ...box.env, CASM_DEPTH: "0" },
        box.dir,
      ),
      { exitCode: 5 },
    );
    assert.equal(box.logs().length, 0);
  } finally {
    box.cleanup();
  }
});
test(
  "running resume and simultaneous resumes refuse one caller without corrupting record",
  { timeout: 20000 },
  async () => {
    const box = sandbox();
    try {
      const first = await start({ agent: "claude", prompt: "one" }, box.env, box.dir);
      const env = { ...box.env, FAKE_DELAY_MS: "100" };
      const outcomes = await Promise.all([
        cli(env, ["resume", first.aliases[0]!, "--", "two"]),
        cli(env, ["resume", "claude:native-test", "--", "three"]),
      ]);
      assert.deepEqual(outcomes.map((value) => value.code).toSorted(), [0, 4]);
      assert.equal(readRecord(box.dir, first.casmId).turns.length, 2);
      const running = await start(
        { agent: "codex", prompt: "hi", background: true },
        { ...env, FAKE_DELAY_MS: "80" },
        box.dir,
      );
      await assert.rejects(resume(running.aliases[0]!, "no", 1, env, box.dir), { exitCode: 4 });
      await wait(running.aliases[0]!, 5, box.dir);
    } finally {
      box.cleanup();
    }
  },
);

test(
  "lastOutputAt stays null when silent and tracks streamed worker output",
  { timeout: 20000 },
  async () => {
    const silentBox = sandbox({ FAKE_MODE: "hang", CASM_KILL_GRACE_MS: "50" });
    const streamBox = sandbox({ FAKE_HANG_AFTER: "1", CASM_KILL_GRACE_MS: "50" });
    try {
      const silent = await start(
        { agent: "claude", prompt: "silent", background: true },
        silentBox.env,
        silentBox.dir,
      );
      await wait(silent.aliases[0]!, 0.05, silentBox.dir);
      assert.equal(status(silent.aliases[0]!, silentBox.dir).lastOutputAt, null);
      await cancel(silent.aliases[0]!, silentBox.env, silentBox.dir);

      const active = await start(
        { agent: "claude", prompt: "stream", background: true },
        streamBox.env,
        streamBox.dir,
      );
      await until(() => status(active.aliases[0]!, streamBox.dir).lastOutputAt !== null, 2000);
      const mid = status(active.aliases[0]!, streamBox.dir);
      assert.equal(mid.status, "running");
      assert(mid.lastOutputAt !== null && Number.isFinite(Date.parse(mid.lastOutputAt)));
      const stopped = await cancel(active.aliases[0]!, streamBox.env, streamBox.dir);
      assert(
        stopped.lastOutputAt !== null &&
          Date.parse(stopped.lastOutputAt) >= Date.parse(mid.lastOutputAt!),
      );
    } finally {
      silentBox.cleanup();
      streamBox.cleanup();
    }
  },
);

test(
  "cancel stops SIGTERM-ignoring grandchild workers and is idempotent when done",
  { timeout: 20000 },
  async () => {
    const box = sandbox({
      FAKE_MODE: "grandchild",
      CASM_KILL_GRACE_MS: "50",
    });
    box.env.FAKE_GRANDCHILD = join(box.root, "grandchild.pid");
    try {
      const running = await start(
        { agent: "claude", prompt: "hang", background: true },
        box.env,
        box.dir,
      );
      // writeFileSync creates the file before it writes the pid, so wait for the content too.
      const readGrandchild = (): number =>
        existsSync(box.env.FAKE_GRANDCHILD!)
          ? Number(readFileSync(box.env.FAKE_GRANDCHILD!, "utf8"))
          : 0;
      await until(() => readGrandchild() > 0, 2000);
      const grandchild = readGrandchild();
      assert(Number.isSafeInteger(grandchild) && grandchild > 0);
      const stopped = await cancel(running.aliases[0]!, box.env, box.dir);
      await until(() => processStart(grandchild) === null, 2000);
      assert.equal(stopped.status, "failed");
      assert.equal(stopped.reason, "cancelled");
      assert(stopped.finishedAt !== null);
      assert.equal(stopped.turns.length, 1);
      assert.equal(stopped.turns[0]!.reason, "cancelled");
      await until(() => status(running.aliases[0]!, box.dir).status === "failed", 1000);

      const finished = await start(
        { agent: "claude", prompt: "already done" },
        { ...box.env, FAKE_MODE: "ok" },
        box.dir,
      );
      const unchanged = await cancel(finished.aliases[0]!, box.env, box.dir);
      assert.equal(unchanged.status, "done");
      assert.equal(unchanged.result, "already done");
      assert.equal(unchanged.turns.length, 1);
    } finally {
      box.cleanup();
    }
  },
);

test("a finished turn records the model the CLI reports running", { timeout: 20000 }, async () => {
  const box = sandbox({ FAKE_MODEL: "claude-opus-5-5" });
  try {
    const ran = await start({ agent: "claude", prompt: "hello" }, box.env, box.dir);
    assert.equal(ran.status, "done");
    assert.equal(readRecord(box.dir, ran.casmId).ranModel, "claude-opus-5-5");

    // codex prints no model; its rollout under the worker CODEX_HOME names it.
    const first = await start({ agent: "codex", prompt: "one", cwd: box.root }, box.env, box.dir);
    const record = readRecord(box.dir, first.casmId);
    assert.equal(record.ranModel, undefined);
    assert.ok(record.workerHome);
    const day = join(record.workerHome, "sessions", "2026", "12", "16");
    mkdirSync(day, { recursive: true });
    writeFileSync(
      join(day, `rollout-2026-12-16T10-37-00-${first.nativeId}.jsonl`),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.3-astra" } }) + "\n",
    );
    const second = await resume(first.aliases[0]!, "two", 1, box.env, box.dir);
    assert.equal(second.ranModel, "gpt-6.3-astra");
  } finally {
    box.cleanup();
  }
});
