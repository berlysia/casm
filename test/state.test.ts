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
  acquireLock,
  ensureState,
  findRecord,
  handleKey,
  readRecord,
  saveRecord,
  stateDirectory,
} from "../src/state.ts";
import type { SessionRecord } from "../src/state.ts";
import { sandbox } from "./helpers.ts";

function record(): SessionRecord {
  const casmId = randomUUID();
  return {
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
    timeout: 1,
    prompt: "hi",
    resume: false,
    turns: [],
    board: null,
    mode: "read-only",
    worktree: null,
    workerHome: null,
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
test("live owner blocks and SIGKILL owner can be reclaimed", { timeout: 5000 }, async () => {
  const box = sandbox();
  const handle = "codex:abc";
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { acquireLock } from ${JSON.stringify(new URL("../src/state.ts", import.meta.url).href)}; acquireLock(process.argv[1], 'codex:abc'); console.log('ready'); setInterval(() => {}, 1000);`,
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
    child.kill("SIGKILL");
    await once(child, "close");
    const release = acquireLock(box.dir, handle);
    release();
  } finally {
    child.kill("SIGKILL");
    box.cleanup();
  }
});
