import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claude } from "../src/adapters/claude.ts";
import { milliseconds, signalGroup, verifyWrite } from "../src/proc.ts";
import { start } from "../src/run.ts";
import { processMatches, processStart } from "../src/state.ts";
import { sandbox, until } from "./helpers.ts";
import { needs } from "./requirements.ts";

const needsPs = await needs("ps");

test("process identity and test duration validation", needsPs, () => {
  assert(processStart(process.pid));
  assert.equal(processStart(-1), null);
  assert.equal(milliseconds({}, "X", 5000), 5000);
  assert.equal(milliseconds({ X: "20" }, "X", 5000), 20);
  assert.throws(() => milliseconds({ X: "bad" }, "X", 5000), { exitCode: 2 });
});
test("write confinement rejects non-root, unverified OS/version and mismatch", () => {
  const box = sandbox();
  try {
    assert.throws(() => verifyWrite(claude, box.root, box.env), { exitCode: 5 });
    assert.equal(spawnSync("/usr/bin/git", ["init", "-q", box.root], { env: box.env }).status, 0);
    const unverified = {
      ...claude,
      capabilities: {
        ...claude.capabilities,
        writeConfined: { linux: { verifiedVersion: null }, darwin: { verifiedVersion: null } },
      },
    };
    assert.throws(() => verifyWrite(unverified, box.root, box.env), /未確認/);
    const verified = {
      ...claude,
      capabilities: {
        ...claude.capabilities,
        writeConfined: {
          linux: { verifiedVersion: "1.0.0" },
          darwin: { verifiedVersion: "1.0.0" },
        },
      },
    };
    // A CLI newer than the checked release still writes: the version is not pinned.
    verifyWrite(verified, realpathSync(box.root), { ...box.env, FAKE_VERSION: "1.0.1" });
  } finally {
    box.cleanup();
  }
});
test(
  "timeout kills a SIGTERM-ignoring grandchild in the worker group",
  { ...needsPs, timeout: 10_000 },
  async () => {
    const box = sandbox({
      FAKE_MODE: "grandchild",
      CASM_WORKER_TIMEOUT_MS: "1500",
      CASM_KILL_GRACE_MS: "50",
    });
    box.env.FAKE_GRANDCHILD = join(box.root, "grandchild");
    try {
      const session = await start(
        { agent: "claude", prompt: "hang", timeout: 1, background: true },
        box.env,
        box.dir,
      );
      await until(() => existsSync(box.env.FAKE_GRANDCHILD!), 4000);
      const grandchild = Number(readFileSync(box.env.FAKE_GRANDCHILD!, "utf8"));
      assert(processStart(grandchild));
      await until(() => processStart(grandchild) === null, 4000);
      const { readRecord } = await import("../src/state.ts");
      assert.equal(readRecord(box.dir, session.casmId).reason, "timeout");
      assert.equal(statSync(session.outputFile).mode & 0o777, 0o600);
      assert.equal(statSync(session.errorFile).mode & 0o777, 0o600);
    } finally {
      const logs = box.logs();
      if (logs[0]) {
        // cleanup() kills the group leader when it remains alive.
        const { listRecords } = await import("../src/state.ts");
        for (const session of listRecords(box.dir))
          if (session.pid !== null && processMatches(session.pid, session.processStart))
            signalGroup(session.pid, "SIGKILL");
      }
      box.cleanup();
    }
  },
);
test(
  "worker closes child stdin so a child reading stdin to EOF does not hang",
  { timeout: 5000 },
  async () => {
    const box = sandbox({ FAKE_MODE: "stdin-eof", CASM_WORKER_TIMEOUT_MS: "2000" });
    try {
      const session = await start({ agent: "codex", prompt: "eof check" }, box.env, box.dir);
      assert.equal(session.status, "done");
      assert.equal(session.result, "eof check");
    } finally {
      box.cleanup();
    }
  },
);
