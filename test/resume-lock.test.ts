import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { after, test } from "node:test";
import { registerSession } from "../src/mailbox.ts";
import { resume, start, status } from "../src/run.ts";
import type { SessionRecord } from "../src/state.ts";
import { pollServeOnce } from "../src/serve.ts";
import type { ServeRequest, ServeResponse } from "../src/serve.ts";
import {
  acquireLock,
  ensureState,
  handleKey,
  processStart,
  readRecord,
  saveRecord,
} from "../src/state.ts";
import { sleep } from "../src/proc.ts";
import { startFakeTorifune } from "./fake-torifune.ts";
import { sandbox, until } from "./helpers.ts";
import { needs } from "./requirements.ts";

const needsPs = await needs("ps");
const needsUnixAndPs = await needs("unix-listen", "ps");

type Box = ReturnType<typeof sandbox>;

// Stands in for a worker that still holds the lock: the lock file names a live `sleep` child as
// its owner, which is all acquireLock inspects (pid plus process start time).
function holdLock(t: TestContext, box: Box, alias: string, seconds: number) {
  const child: ChildProcess = spawn("sleep", [String(seconds)], { stdio: "ignore" });
  const path = join(ensureState(box.dir), `lock-${handleKey(alias)}`);
  t.after(() => {
    child.kill("SIGKILL");
    rmSync(path, { force: true });
  });
  writeFileSync(
    path,
    JSON.stringify({ pid: child.pid, start: processStart(child.pid!), token: "faked-owner" }),
    { mode: 0o600 },
  );
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return { child, path, exited };
}

// One finished session serves every test that fails before launching a CLI: starting a session
// costs about 150 ms, and the file has a 3 s budget. Tests that need other state restore it.
let sharedSession: Promise<{ box: Box; first: SessionRecord; alias: string }> | null = null;
function finished(): NonNullable<typeof sharedSession> {
  sharedSession ??= (async () => {
    const box = sandbox();
    const first = await start({ agent: "codex", prompt: "one", cwd: box.root }, box.env, box.dir);
    assert.equal(first.status, "done");
    return { box, first, alias: first.aliases[0]! };
  })();
  return sharedSession;
}
after(async () => {
  if (sharedSession !== null) (await sharedSession).box.cleanup();
  (await chains.catch(() => null))?.box.cleanup();
});
// Started at load so its process launches overlap the waiting tests; the 3 s file budget does not
// fit them in sequence. This checks the real start-then-resume path; the owner-exits test above is
// what reliably catches a missing settle wait. Batched because twenty workers starting together
// missed the fixed 5 s worker startup limit on a loaded CI runner.
const CHAINS = 20;
const CHAIN_BATCH = 10;
const chains = (async () => {
  const box = sandbox();
  const outcomes: Array<{ first: string; second: string }> = [];
  for (let offset = 0; offset < CHAINS; offset += CHAIN_BATCH) {
    const batch = await Promise.all(
      Array.from({ length: CHAIN_BATCH }, async (_, step) => {
        const index = offset + step;
        const first = await start(
          { agent: "codex", prompt: `p${index}`, cwd: box.root },
          box.env,
          box.dir,
        );
        const second = await resume(first.aliases[0]!, `q${index}`, 5, box.env, box.dir);
        return { first: first.status, second: second.status };
      }),
    );
    outcomes.push(...batch);
  }
  return { box, outcomes };
})();
chains.catch(() => {});
const withSettle = (box: Box, value: string): NodeJS.ProcessEnv => ({
  ...box.env,
  CASM_LOCK_SETTLE_MS: value,
});
// Marks the shared record running with a live pid and puts the original back when the test ends.
function markRunning(t: TestContext, box: Box, first: SessionRecord, pid: number): void {
  const original = readRecord(box.dir, first.casmId);
  t.after(() => saveRecord(box.dir, original));
  saveRecord(box.dir, {
    ...original,
    status: "running",
    pid,
    processStart: processStart(pid),
  });
}

test(
  "done record, owner exits after 200 ms: resume waits, then succeeds and the CLI starts only after the owner exited",
  needsPs,
  async (t) => {
    const { box, alias } = await finished();
    const launched = box.logs().length;
    const owner = holdLock(t, box, alias, 0.2);
    let ownerExited = false;
    void owner.exited.then(() => {
      ownerExited = true;
      rmSync(owner.path, { force: true });
    });
    const began = Date.now();
    // The worker budget only bounds the fake CLI run, which returns at once; 1 s ran out on a loaded
    // CI runner.
    const pending = resume(alias, "again", 10, box.env, box.dir);
    await sleep(100);
    assert.equal(ownerExited, false);
    assert.equal(box.logs().length, launched);
    const record = await pending;
    assert.equal(ownerExited, true);
    assert.ok(Date.now() - began >= 150);
    assert.equal(record.status, "done");
    assert.equal(status(alias, box.dir).status, "done");
    assert.equal(box.logs().length, launched + 1);
  },
);

test(
  "done record, owner never exits, CASM_LOCK_SETTLE_MS=100: Session locked (4) after about 100 ms",
  needsPs,
  async (t) => {
    const { box, alias } = await finished();
    const launched = box.logs().length;
    holdLock(t, box, alias, 30);
    const began = Date.now();
    const beganMono = performance.now();
    await assert.rejects(resume(alias, "again", 1, withSettle(box, "100"), box.dir), {
      exitCode: 4,
      message: /Session locked/,
    });
    // Why two clocks: the product waits until a Date.now() deadline, so the Date.now() elapsed time
    // never falls below the floor, while a wall-clock jump only shortens the real elapsed time and
    // cannot push it over the ceiling. The ceiling is therefore measured monotonically.
    const waited = Date.now() - began;
    const waitedMono = performance.now() - beganMono;
    assert.ok(waited >= 90 && waitedMono < 700, `waited ${waited} ms (monotonic ${waitedMono} ms)`);
    assert.equal(box.logs().length, launched);
  },
);

test(
  "running record with a live owner: Session is running (4) without waiting",
  needsPs,
  async (t) => {
    const { box, first, alias } = await finished();
    const launched = box.logs().length;
    const owner = holdLock(t, box, alias, 30);
    markRunning(t, box, first, owner.child.pid!);
    const began = performance.now();
    await assert.rejects(resume(alias, "again", 1, box.env, box.dir), {
      exitCode: 4,
      message: /Session is running/,
    });
    assert.ok(performance.now() - began < 500);
    assert.equal(box.logs().length, launched);
  },
);

test(
  "a held lock whose record turns running during the wait: Session is running (4) before the settle limit",
  needsPs,
  async (t) => {
    const { box, first, alias } = await finished();
    const owner = holdLock(t, box, alias, 30);
    const began = performance.now();
    const rejected = assert.rejects(resume(alias, "again", 1, withSettle(box, "2000"), box.dir), {
      exitCode: 4,
      message: /Session is running/,
    });
    await sleep(50);
    markRunning(t, box, first, owner.child.pid!);
    await rejected;
    assert.ok(performance.now() - began < 1000);
  },
);

test("20 fresh sessions: a foreground start returns done and the immediate resume never meets Session locked", async () => {
  const { outcomes } = await chains;
  assert.deepEqual(
    outcomes.filter((item) => item.first !== "done" || item.second !== "done"),
    [],
  );
});

test("CASM_LOCK_SETTLE_MS of -1, 1.5, abc and 10001: Invalid CASM_LOCK_SETTLE_MS (2), no CLI start", async () => {
  const { box, alias } = await finished();
  const launched = box.logs().length;
  for (const value of ["-1", "1.5", "abc", "10001"]) {
    await assert.rejects(resume(alias, "again", 1, withSettle(box, value), box.dir), {
      exitCode: 2,
      message: /Invalid CASM_LOCK_SETTLE_MS/,
    });
  }
  assert.equal(box.logs().length, launched);
});

test("CASM_LOCK_SETTLE_MS=0: a held lock fails at once", needsPs, async (t) => {
  const { box, alias } = await finished();
  holdLock(t, box, alias, 30);
  const began = performance.now();
  await assert.rejects(resume(alias, "again", 1, withSettle(box, "0"), box.dir), {
    exitCode: 4,
  });
  assert.ok(performance.now() - began < 300);
});

test(
  "notAfter 100 ms ahead, owner never exits: Session locked (4) after about 100 ms, no CLI start",
  needsPs,
  async (t) => {
    const { box, alias } = await finished();
    const launched = box.logs().length;
    holdLock(t, box, alias, 30);
    const began = Date.now();
    const beganMono = performance.now();
    // Why a 10 s settle and a 5 s ceiling: a resume that ignores notAfter waits out the settle, so the
    // default 2 s settle left only 1.5-2 s between "stopped at notAfter" and "kept waiting". A full run
    // once took 1529 ms here; the cause is either the wall-clock jump observed on this WSL
    // (+1.64-1.81 s) or load, and is not yet isolated. With 10 s the two cases are 10 s apart. A 700 ms
    // ceiling failed 2 of 16 full runs.
    // Why two clocks: the product waits until a Date.now() deadline, so the Date.now() elapsed time
    // never falls below the floor, while a wall-clock jump only shortens the real elapsed time.
    await assert.rejects(
      resume(alias, "again", 1, withSettle(box, "10000"), box.dir, Date.now() + 100),
      {
        exitCode: 4,
        message: /Session locked/,
      },
    );
    const waited = Date.now() - began;
    const waitedMono = performance.now() - beganMono;
    assert.ok(
      waited >= 90 && waitedMono < 5000,
      `waited ${waited} ms (monotonic ${waitedMono} ms)`,
    );
    assert.equal(box.logs().length, launched);
  },
);

test("owner exits after 50 ms, notAfter 30 ms ahead: 4 or 5, no CLI start", needsPs, async (t) => {
  const { box, alias } = await finished();
  const launched = box.logs().length;
  const owner = holdLock(t, box, alias, 0.05);
  const removed = owner.exited.then(() => rmSync(owner.path, { force: true }));
  await assert.rejects(
    resume(alias, "again", 1, box.env, box.dir, Date.now() + 30),
    (error: Error & { exitCode?: number }) => error.exitCode === 4 || error.exitCode === 5,
  );
  assert.equal(box.logs().length, launched);
  // The late removal would otherwise delete the lock a following test holds on the same session.
  await removed;
});

test("a lock acquired after notAfter is released and exits 5 (Request deadline exceeded) without a CLI start", async () => {
  const { box, alias } = await finished();
  const launched = box.logs().length;
  await assert.rejects(resume(alias, "again", 1, box.env, box.dir, Date.now() - 1), {
    exitCode: 5,
    message: /Request deadline exceeded/,
  });
  assert.equal(box.logs().length, launched);
  assert.equal(existsSync(join(box.dir, `lock-${handleKey(alias)}`)), false);
});

test(
  "serve op resume with a deadline 100 ms ahead and a held lock: 4 or 5, no CLI start",
  needsUnixAndPs,
  async (t) => {
    const { box, alias } = await finished();
    const launched = box.logs().length;
    holdLock(t, box, alias, 30);
    const daemon = await startFakeTorifune(box.env.TORIFUNE_DEVICE_HOME!);
    t.after(() => daemon.close());
    const session = await registerSession(
      {
        kind: "casm-serve",
        version: "1",
        installationId: "casm-serve",
        nativeSessionId: "casm-serve",
        instanceId: "s1",
        displayName: "casm serve",
        state: "running",
      },
      box.env,
    );
    const allowed = join(box.root, "allowed");
    mkdirSync(allowed, { recursive: true });
    writeFileSync(
      join(box.dir, "serve.json"),
      JSON.stringify({
        allowedDevices: ["dev-a"],
        allowedOps: ["resume"],
        allowedAgents: ["codex"],
        allowedCwdRoots: [allowed],
        allowWrite: false,
      }),
      { mode: 0o600 },
    );
    const req: ServeRequest = {
      protocol: 1,
      requestId: "resume-1",
      op: "resume",
      targetHandle: alias,
      prompt: "again",
      from: "claude:caller",
      depth: 0,
      deadline: Date.now() + 100,
    };
    daemon.pushInbox(session.id, {
      message: { deviceId: "dev-a", messageId: req.requestId },
      from: {
        deviceId: "dev-a",
        sessionId: "remote-caller",
        harness: { kind: "casm", installationId: "casm", nativeSessionId: "casm" },
      },
      to: { deviceId: daemon.deviceId, sessionId: session.id },
      contentType: "text/plain",
      body: JSON.stringify(req),
      replyTo: null,
      createdAt: new Date().toISOString(),
      delivery: {
        localSavedAt: new Date().toISOString(),
        deviceSavedAt: new Date().toISOString(),
        adapterAcceptedAt: null,
        acknowledgedAt: null,
      },
    });
    await pollServeOnce(session.id, box.dir, box.env, { activeSpawns: 0 });
    await until(() => daemon.sentMessages.length > 0);
    const reply = JSON.parse((daemon.sentMessages[0] as { body: string }).body) as ServeResponse;
    assert.ok(reply.exitCode === 4 || reply.exitCode === 5, JSON.stringify(reply));
    assert.equal(box.logs().length, launched);
  },
);

test(
  "acquireLock failures carry lock: held for a live owner, initializing for an empty lock file",
  needsPs,
  async (t) => {
    const box = sandbox();
    t.after(() => box.cleanup());
    const owner = holdLock(t, box, "codex:held", 30);
    assert.throws(
      () => acquireLock(box.dir, "codex:held"),
      (error: Error & { exitCode?: number; lock?: string }) =>
        error.exitCode === 4 && error.lock === "held",
    );
    rmSync(owner.path);
    writeFileSync(join(box.dir, `lock-${handleKey("codex:init")}`), "", { mode: 0o600 });
    assert.throws(
      () => acquireLock(box.dir, "codex:init"),
      (error: Error & { exitCode?: number; lock?: string }) =>
        error.exitCode === 4 && error.lock === "initializing",
    );
  },
);
