import assert from "node:assert/strict";
import { test } from "node:test";
import { cancel, start, wait, waitMany } from "../src/run.ts";
import { sandbox } from "./helpers.ts";

test("worker timeout fails and does not retry CLI errors", { timeout: 20000 }, async () => {
  const box = sandbox({
    FAKE_MODE: "hang",
    CASM_WORKER_TIMEOUT_MS: "2500",
    CASM_KILL_GRACE_MS: "50",
  });
  try {
    const timed = await start({ agent: "claude", prompt: "hang", timeout: 1 }, box.env, box.dir);
    assert.equal(timed.status, "failed");
    assert.equal(timed.reason, "timeout");
    const failed = await start(
      { agent: "claude", prompt: "rate limit" },
      { ...box.env, FAKE_MODE: "error", CASM_WORKER_TIMEOUT_MS: "5000" },
      box.dir,
    );
    assert.equal(failed.status, "failed");
    assert.equal(failed.reason!.length, 2000);
    assert.equal(box.logs().length, 2);
  } finally {
    box.cleanup();
  }
});
test("wait timeout leaves worker running until it completes", { timeout: 20000 }, async () => {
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
    assert.equal((await wait(running.aliases[0]!, 5, box.dir)).record.result, "eventually");
  } finally {
    box.cleanup();
  }
});

test(
  "waitMany waits for all or --any and reports timeouts and failures",
  { timeout: 20000 },
  async () => {
    const box = sandbox({ CASM_KILL_GRACE_MS: "50" });
    const handles: string[] = [];
    try {
      const a = await start(
        { agent: "claude", prompt: "a", background: true },
        { ...box.env, FAKE_DELAY_MS: "20" },
        box.dir,
      );
      const b = await start(
        { agent: "codex", prompt: "b", background: true },
        { ...box.env, FAKE_DELAY_MS: "90" },
        box.dir,
      );
      const allOk = await waitMany([a.aliases[0]!, b.aliases[0]!], { timeout: 2 }, box.dir);
      assert.equal(allOk.exitCode, 0);
      assert.deepEqual(
        allOk.records.map((r) => r.status),
        ["done", "done"],
      );

      const errRun = await start(
        { agent: "claude", prompt: "fail", background: true },
        { ...box.env, FAKE_MODE: "error", FAKE_DELAY_MS: "20" },
        box.dir,
      );
      const hangRun = await start(
        { agent: "claude", prompt: "slow", background: true },
        { ...box.env, FAKE_MODE: "hang" },
        box.dir,
      );
      handles.push(hangRun.aliases[0]!);
      const anyFail = await waitMany(
        [errRun.aliases[0]!, hangRun.aliases[0]!],
        { any: true, timeout: 2 },
        box.dir,
      );
      assert.equal(anyFail.exitCode, 1);
      assert.deepEqual(
        anyFail.records.map((r) => r.status),
        ["failed", "running"],
      );

      const hangTwo = await start(
        { agent: "codex", prompt: "slow2", background: true },
        { ...box.env, FAKE_MODE: "hang" },
        box.dir,
      );
      handles.push(hangTwo.aliases[0]!);
      const timed = await waitMany(
        [hangRun.aliases[0]!, hangTwo.aliases[0]!],
        { any: true, timeout: 0.02 },
        box.dir,
      );
      assert.equal(timed.exitCode, 10);
      assert.deepEqual(
        timed.records.map((r) => r.status),
        ["running", "running"],
      );

      await assert.rejects(waitMany([], {}, box.dir), { exitCode: 2 });
      await assert.rejects(waitMany(["claude:missing"], {}, box.dir), { exitCode: 2 });
    } finally {
      for (const h of handles) await cancel(h, box.env, box.dir);
      box.cleanup();
    }
  },
);
