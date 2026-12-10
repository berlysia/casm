import assert from "node:assert/strict";
import {
  closeSync,
  openSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { isSshLocked } from "../src/project/git.ts";
import { projectDiagnostics } from "../src/project/diagnostics.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { sweep } from "../src/project/hub.ts";
import { registerRuntime, hubRuntime } from "../src/project/runtime.ts";
import { sshWatcher } from "../src/project/ssh-watch.ts";
import { append, readEvents } from "../src/project/store.ts";
import { newThread, threadView } from "../src/project/thread.ts";
import { git, until } from "./helpers.ts";
import { hubOnce, projectBox, settle } from "./project-helpers.ts";

test("classifies SSH agent errors independently of Git and session locks", () => {
  for (const message of [
    "ssh-route: no key in the agent",
    "Run keys ssh unlock first",
    "git@example: Permission denied (publickey).",
  ])
    assert.ok(isSshLocked(new Error(message)));
  for (const message of [
    "index.lock exists",
    "unlock failed",
    "Permission denied (password)",
    "Host key verification failed",
    "fatal: repository not found",
  ])
    assert.ok(!isSshLocked(message));
});

function fixture(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const bin = join(box.root, "probe-bin");
  mkdirSync(bin);
  const env = {
    ...box.env,
    PATH: bin + ":" + box.bin,
    CASM_HUB_POLL_MS: "60000",
    READY: join(box.root, "ready"),
    CALLS: join(box.root, "calls"),
  };
  const command = (name: string, script: string) =>
    writeFileSync(join(bin, name), "#!/bin/sh\n" + script, { mode: 0o700 });
  const unlock = () => writeFileSync(env.READY, "");
  return { ...box, command, env, unlock };
}

function startHub(w: ReturnType<typeof fixture>) {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import {runHub} from "./src/project/hub.ts"; await runHub(process.argv[1], process.env, {project:"demo", once:false, maxConcurrent:3, report:()=>{}});',
      w.dir,
    ],
    { env: w.env, stdio: "inherit" },
  );
  const exit = once(child, "exit");
  return async (signal: NodeJS.Signals) => {
    child.kill(signal);
    assert.deepEqual(await exit, [0, null]);
  };
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(signal + " stops the Hub's only wait process and clears private runtime", async (t) => {
    const w = fixture(t);
    w.command("keys", 'echo "$$ $*" >> "$CALLS"\nexec /bin/sleep 300');
    w.command(
      "git",
      'if [ "$3" = ls-remote ]; then echo "keys ssh unlock" >&2; exit 1; fi\nexec /usr/bin/git "$@"',
    );
    git(w.repo, "remote", "add", "origin", w.repo);
    for (let i = 0; i < 2; ++i)
      append(w.dir, "demo", {
        kind: "thread.requested",
        origin: "agent",
        thread: "coord",
        agent: "codex",
        title: "test",
        brief: "request",
      });
    const stop = startHub(w);
    let pid = 0;
    try {
      await until(() => existsSync(w.env.CALLS), 5000);
      await until(
        () =>
          projectDiagnostics(w.dir, "demo").coordinator.pendingRequests.every(
            (r) => r.reason === "ssh_locked",
          ),
        5000,
      );
      const calls = readFileSync(w.env.CALLS, "utf8").trim().split("\n");
      assert.equal(calls.length, 1);
      assert.match(calls[0]!, /^\d+ ssh wait$/);
      pid = Number(calls[0]!.split(" ")[0]);
      const d = projectDiagnostics(w.dir, "demo");
      assert.equal(d.hub.ssh?.watcher, "keys");
      assert.equal(d.hub.activeCount, 0);
      assert.deepEqual(
        d.coordinator.pendingRequests.map((r) => r.reason),
        ["ssh_locked", "ssh_locked"],
      );
      assert.equal(statSync(join(w.dir, "runtime")).mode & 0o777, 0o700);
      assert.equal(statSync(join(w.dir, "runtime/hub.json")).mode & 0o777, 0o600);
    } finally {
      await stop(signal);
    }
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(hubRuntime(w.dir), null);
  });
}

test("keys wait wakes the sleeping Hub and opens the original request without another submission", async (t) => {
  const w = fixture(t);
  w.command("keys", 'echo "$*" >> "$CALLS"\nwhile [ ! -f "$READY" ]; do /bin/sleep 0.02; done');
  w.command(
    "git",
    'if [ "$3" = ls-remote ] && [ ! -f "$READY" ]; then echo "keys ssh unlock" >&2; exit 1; fi\nexec /usr/bin/git "$@"',
  );
  git(w.repo, "remote", "add", "origin", w.repo);
  w.setResult("ok");
  const request = append(w.dir, "demo", {
    kind: "thread.requested",
    origin: "agent",
    thread: "coord",
    agent: "codex",
    title: "retry",
    brief: "original",
  });
  const stop = startHub(w);
  try {
    await until(() => existsSync(w.env.CALLS), 5000);
    assert.equal(
      readEvents(w.dir, "demo").some((e) => e.kind === "thread.refused"),
      false,
    );
    w.unlock();
    await until(() => readEvents(w.dir, "demo").some((e) => e.kind === "thread.created"), 5000);
    assert.equal(projectDiagnostics(w.dir, "demo").hub.ssh, null);
  } finally {
    await stop("SIGTERM");
  }
  await settle(w.dir);
  assert.equal(readEvents(w.dir, "demo").filter((e) => e.requestSeq === request.seq).length, 1);
  assert.equal(w.logs().length, 1);
});

test("without keys, ssh-add probes with backoff and releases all waiting operations", async (t) => {
  const w = fixture(t);
  w.command("ssh-add", 'echo "$*" >> "$CALLS"\n[ -f "$READY" ]');
  const finish = registerRuntime(w.dir, "hub", w.env);
  let wakes = 0;
  const watcher = sshWatcher(w.dir, w.env, () => {
    wakes++;
  });
  try {
    const gate = watcher.project("demo");
    gate.wait("t-one", "keys ssh unlock");
    gate.wait("t-two", "keys ssh unlock");
    await until(() => hubRuntime(w.dir)?.sshWait?.state.watcher === "backoff", 5000);
    assert.equal(hubRuntime(w.dir)?.sshWait?.state.command, "ssh-add");
    assert.equal(readFileSync(w.env.CALLS, "utf8"), "-l\n");
    w.unlock();
    await until(() => wakes === 1, 5000);
    assert.ok(!gate.blocked("t-one") && !gate.blocked("t-two"));
    assert.equal(hubRuntime(w.dir)?.sshWait, undefined);
  } finally {
    await watcher.stop();
    finish();
  }
});

test("direct worktree fetch waits under the same ID and leaves its dependent alive", async (t) => {
  const w = fixture(t);
  w.setResult('@casm {"kind":"state","state":"review_ready"}');
  git(w.repo, "remote", "add", "origin", w.repo);
  w.command(
    "git",
    'if [ "$3" = fetch ] && [ ! -f "$READY" ]; then echo "Permission denied (publickey)" >&2; exit 1; fi\nexec /usr/bin/git "$@"',
  );
  const parent = await newThread(w.dir, w.env, {
    project: "demo",
    origin: "human",
    agent: "codex",
    brief: "original",
    model: "test-model",
  });
  const child = await newThread(w.dir, w.env, {
    project: "demo",
    origin: "human",
    agent: "codex",
    brief: "next",
    mode: "read-only",
    after: [parent.thread],
  });
  const run = () => sweep(w.dir, w.env, "demo", hubOnce);
  await run();
  assert.equal(parent.state, "waiting");
  assert.equal(threadView(w.dir, "demo", child.thread).state, "waiting");
  assert.equal(projectDiagnostics(w.dir, "demo").hub.activeCount, 0);
  w.unlock();
  await run();
  await settle(w.dir);
  await run();
  await settle(w.dir);
  assert.equal(threadView(w.dir, "demo", parent.thread).casmId, parent.casmId);
  assert.equal(threadView(w.dir, "demo", parent.thread).model, "test-model");
  assert.equal(
    readEvents(w.dir, "demo").filter(
      (e) => e.kind === "turn.finished" && e.thread === parent.thread,
    ).length,
    1,
  );
  assert.equal(w.logs().length, 2);
});

test("direct CLI creation persists the brief before ls-remote can resolve the default branch", async (t) => {
  const w = fixture(t);
  w.setResult("ok");
  git(w.repo, "remote", "add", "origin", w.repo);
  w.command(
    "git",
    'if [ "$3" = ls-remote ] && [ ! -f "$READY" ]; then echo "keys ssh unlock" >&2; exit 1; fi\nexec /usr/bin/git "$@"',
  );
  // A file descriptor also captures the CLI result on hosts without socket-pair stdio.
  const path = join(w.root, "cli-output");
  const output = openSync(path, "w");
  try {
    const child = spawn(
      process.execPath,
      ["src/cli.ts", "thread", "new", "demo", "codex", "--", "original CLI brief"],
      { env: w.env, stdio: ["ignore", output, "inherit"] },
    );
    assert.deepEqual(await once(child, "exit"), [0, null]);
  } finally {
    closeSync(output);
  }
  const pending = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(pending.state, "waiting");
  await sweep(w.dir, w.env, "demo", hubOnce);
  assert.equal(threadView(w.dir, "demo", pending.thread).state, "waiting");
  w.unlock();
  await sweep(w.dir, w.env, "demo", hubOnce);
  await settle(w.dir);
  const view = threadView(w.dir, "demo", pending.thread);
  assert.equal(view.handle, pending.handle);
  assert.equal(view.targetRef, "refs/heads/" + git(w.repo, "branch", "--show-current"));
  assert.equal(w.logs().length, 1);
});
