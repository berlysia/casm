import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  acquireKeyedLock,
  acquireLock,
  ensureState,
  findRecord,
  firstLineOfPrompt,
  handleKey,
  hashPrompt,
  keyedLockHeld,
  lockOwnerAlive,
  PROMPT_FIRST_LINE_MAX_BYTES,
  readRecord,
  saveRecord,
  SCHEMA_VERSION,
  stateDirectory,
} from "../src/state.ts";
import type { SessionRecord } from "../src/state.ts";
import { sandbox } from "./helpers.ts";

function record(): SessionRecord {
  const casmId = randomUUID();
  return {
    schemaVersion: SCHEMA_VERSION,
    casmId,
    agent: "claude",
    nativeId: null,
    aliases: [`claude:casm-${casmId}`],
    cwd: "/tmp",
    parent: null,
    depth: 0,
    pid: null,
    processStart: null,
    status: "running",
    result: null,
    reason: null,
    outputFile: "",
    errorFile: "",
    write: false,
    model: null,
    effort: null,
    timeout: 1,
    startedAt: "2026-11-30T00:00:00.000Z",
    finishedAt: null,
    lastOutputAt: null,
    turnStartedAt: "2026-11-30T00:00:00.000Z",
    prompt: "hi",
    resume: false,
    turns: [],
    board: null,
    mode: "read-only",
    worktree: null,
    workerHome: null,
    project: null,
    cloud: null,
  };
}
test("private atomic records and SHA-256 index; invalid handles never escape", () => {
  const root = mkdtempSync(join(tmpdir(), "casm-state-"));
  const dir = join(root, "casm");
  const prior = process.umask(0o022);
  try {
    const session = record();
    saveRecord(dir, session);
    assert.deepEqual(readRecord(dir, session.casmId), session);
    assert.deepEqual(findRecord(dir, session.aliases[0]!), session);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    for (const name of readdirSync(dir))
      assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600);
    assert(readdirSync(dir).some((name) => /^index-[a-f0-9]{64}\.json$/.test(name)));
    assert.throws(() => findRecord(dir, "codex:..%2F..%2Fetc"), /Invalid handle/);
    assert.equal(stateDirectory({ HOME: root }), join(root, ".local/state/casm"));
    assert.equal(stateDirectory({ HOME: root, XDG_STATE_HOME: root }), dir);
  } finally {
    process.umask(prior);
    rmSync(root, { recursive: true, force: true });
  }
});
test("unsafe directories fail with code 3", () => {
  const root = mkdtempSync(join(tmpdir(), "casm-state-"));
  try {
    const target = join(root, "target");
    mkdirSync(target);
    chmodSync(target, 0o755);
    const link = join(root, "link");
    symlinkSync(target, link);
    for (const dir of [target, link]) assert.throws(() => ensureState(dir), { exitCode: 3 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("a live PID with a different start time does not own a stale lock", () => {
  const root = mkdtempSync(join(tmpdir(), "casm-state-"));
  try {
    const dir = ensureState(join(root, "casm"));
    const path = join(dir, `lock-${handleKey("codex:abc")}`);
    writeFileSync(
      path,
      JSON.stringify({ pid: process.pid, start: "different-start", token: "stale" }),
      { mode: 0o600 },
    );
    const release = acquireLock(dir, "codex:abc");
    assert.throws(() => acquireLock(dir, "codex:abc"), { exitCode: 4 });
    release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("opaque lock owners survive denied probes and expire only on ESRCH", (t) => {
  const pid = process.pid + 1;
  const start = "lock:" + randomUUID();
  const probe = t.mock.method(process, "kill", () => {
    throw Object.assign(new Error("denied"), { code: "EPERM" });
  });
  assert.equal(lockOwnerAlive(process.pid, start), false);
  assert.equal(lockOwnerAlive(-1, start), false);
  assert.equal(probe.mock.callCount(), 0);
  assert.equal(lockOwnerAlive(pid, start), true);
  assert.deepEqual(probe.mock.calls[0]!.arguments, [pid, 0]);
  probe.mock.mockImplementation(() => {
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
  assert.equal(lockOwnerAlive(pid, start), false);
});
test("live owner blocks and SIGKILL owner can be reclaimed", { timeout: 5000 }, async () => {
  const box = sandbox({}, false, { ps: "optional" });
  const handle = "codex:abc";
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { acquireLock, acquireKeyedLock } from ${JSON.stringify(new URL("../src/state.ts", import.meta.url).href)};
       acquireLock(process.argv[1], 'codex:abc');
       acquireKeyedLock(process.argv[1], 'casm-hub');
       console.log('ready');
       setInterval(() => {}, 1000);`,
      box.dir,
    ],
    {
      shell: false,
      env: box.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  try {
    await once(child.stdout, "data");
    assert.throws(() => acquireLock(box.dir, handle), { exitCode: 4 });
    assert.equal(keyedLockHeld(box.dir, "casm-hub"), true);
    assert.throws(() => acquireKeyedLock(box.dir, "casm-hub", { attempts: 1 }), { exitCode: 4 });
    child.kill("SIGKILL");
    await once(child, "close");
    assert.equal(keyedLockHeld(box.dir, "casm-hub"), false);
    acquireKeyedLock(box.dir, "casm-hub", { attempts: 1 })();
    const release = acquireLock(box.dir, handle);
    release();
  } finally {
    child.kill("SIGKILL");
    box.cleanup();
  }
});
test("legacy pre-C1 records backfill schemaVersion 0 and null fields; prompt hashing and truncation", () => {
  const root = mkdtempSync(join(tmpdir(), "casm-legacy-"));
  const dir = ensureState(join(root, "casm"));
  try {
    const casmId = randomUUID();
    const legacy = {
      casmId,
      agent: "codex",
      nativeId: "n1",
      aliases: [`codex:casm-${casmId}`, "codex:n1"],
      cwd: "/tmp/repo",
      parent: null,
      depth: 1,
      pid: null,
      processStart: null,
      status: "done",
      result: "ok",
      reason: null,
      outputFile: "",
      errorFile: "",
      write: false,
      model: null,
      timeout: 60,
      prompt: "old",
      resume: false,
      turns: [{ status: "done", result: "ok", reason: null }],
    };
    writeFileSync(join(dir, `${casmId}.json`), JSON.stringify(legacy), { mode: 0o600 });
    const loaded = readRecord(dir, casmId);
    assert.equal(loaded.schemaVersion, 0);
    assert.equal(loaded.effort, null);
    assert.equal(loaded.startedAt, null);
    assert.equal(loaded.finishedAt, null);
    assert.equal(loaded.lastOutputAt, null);
    assert.equal(loaded.turnStartedAt, null);
    assert.deepEqual(loaded.turns, [
      {
        status: "done",
        result: "ok",
        reason: null,
        startedAt: null,
        finishedAt: null,
        promptSha256: null,
        promptFirstLine: null,
      },
    ]);
    assert.equal(hashPrompt("abc").length, 64);
    assert.equal(firstLineOfPrompt("first\r\nsecond"), "first");
    const longUtf8 = "あ".repeat(1000);
    const truncated = firstLineOfPrompt(longUtf8);
    assert(Buffer.byteLength(truncated, "utf8") <= PROMPT_FIRST_LINE_MAX_BYTES);
    assert.equal(Buffer.from(truncated, "utf8").toString("utf8"), truncated);
    assert.equal(truncated.length, Math.floor(PROMPT_FIRST_LINE_MAX_BYTES / 3));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
