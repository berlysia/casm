import assert from "node:assert/strict";
import { test } from "node:test";
import { start, resume, sessions, status, wait } from "../src/run.ts";
import { signalGroup } from "../src/proc.ts";
import { findRecord, processStart, readRecord, saveRecord } from "../src/state.ts";
import { cli, sandbox, until } from "./helpers.ts";

test(
  "spawn and resume preserve record and both handle aliases; environment propagates",
  { timeout: 5000 },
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
      assert.equal(log.cwd, box.root);
      assert(log.args.includes("m1"));
      const second = await resume(
        first.aliases[0]!,
        "second",
        1,
        { ...box.env, CASM_DEPTH: "0" },
        box.dir,
      );
      assert.equal(second.casmId, first.casmId);
      assert.equal(second.turns.length, 2);
      assert.equal(second.result, "second");
      assert.deepEqual(status("codex:native-test", box.dir), status(first.aliases[0]!, box.dir));
      assert.equal(box.logs()[1]!.args[1], "resume");
    } finally {
      box.cleanup();
    }
  },
);
test("background wait resolves native alias and preserves record", { timeout: 5000 }, async () => {
  const box = sandbox({ FAKE_DELAY_MS: "40" });
  try {
    const running = await start(
      { agent: "claude", prompt: "hello", background: true },
      box.env,
      box.dir,
    );
    assert.equal(running.status, "running");
    assert.equal(running.nativeId, null);
    const complete = await wait(running.aliases[0]!, 1, box.dir);
    assert.equal(complete.exitCode, 0);
    assert.equal(complete.record.result, "hello");
    assert.equal(findRecord(box.dir, "claude:native-test")!.casmId, running.casmId);
  } finally {
    box.cleanup();
  }
});
test("worker timeout fails and does not retry CLI errors", { timeout: 5000 }, async () => {
  const box = sandbox({
    FAKE_MODE: "hang",
    CASM_WORKER_TIMEOUT_MS: "350",
    CASM_KILL_GRACE_MS: "50",
  });
  try {
    const timed = await start({ agent: "claude", prompt: "hang", timeout: 1 }, box.env, box.dir);
    assert.equal(timed.status, "failed");
    assert.equal(timed.reason, "timeout");
    const failed = await start(
      { agent: "claude", prompt: "rate limit" },
      { ...box.env, FAKE_MODE: "error", CASM_WORKER_TIMEOUT_MS: "500" },
      box.dir,
    );
    assert.equal(failed.status, "failed");
    assert.equal(failed.reason!.length, 2000);
    assert.equal(box.logs().length, 2);
  } finally {
    box.cleanup();
  }
});
test(
  "killed supervisor and PID reuse become orphaned via status/ls/wait",
  { timeout: 5000 },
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
      assert.equal(
        sessions(box.dir).find((item) => item.casmId === second.casmId)!.reason,
        "orphaned",
      );
      assert.equal((await wait(second.aliases[0]!, 1, box.dir)).exitCode, 1);
    } finally {
      if (group !== null) signalGroup(group, "SIGKILL");
      box.cleanup();
    }
  },
);
test("wait timeout leaves worker running until it completes", { timeout: 5000 }, async () => {
  const box = sandbox({ FAKE_DELAY_MS: "120" });
  try {
    const running = await start(
      { agent: "claude", prompt: "eventually", background: true },
      box.env,
      box.dir,
    );
    const early = await wait(running.aliases[0]!, 0.02, box.dir);
    assert.equal(early.exitCode, 10);
    assert.equal(early.record.status, "running");
    assert.equal((await wait(running.aliases[0]!, 1, box.dir)).record.result, "eventually");
  } finally {
    box.cleanup();
  }
});
test("depth limit and --write prevent launch", async () => {
  const box = sandbox({ CASM_DEPTH: "2" });
  try {
    await assert.rejects(start({ agent: "claude", prompt: "no" }, box.env, box.dir), {
      exitCode: 6,
    });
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
  { timeout: 5000 },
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
      await wait(running.aliases[0]!, 1, box.dir);
    } finally {
      box.cleanup();
    }
  },
);
