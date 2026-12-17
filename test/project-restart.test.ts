import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  cpSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { test } from "node:test";
import { refreshRecord } from "../src/run.ts";
import { cliPath } from "../src/proc.ts";
import { runHub } from "../src/project/hub.ts";
import { say } from "../src/project/human.ts";
import {
  prepareRestart,
  RELAUNCH_EXIT,
  registerRuntime,
  restart,
  startHub,
  systemStatus,
  versions,
} from "../src/project/runtime.ts";
import { append, initProject, readEvents } from "../src/project/store.ts";
import { newThread } from "../src/project/thread.ts";
import { findRecord, listRecords, processMatches, readRecord } from "../src/state.ts";
import { until } from "./helpers.ts";
import { human, hubOnce, projectBox, settle } from "./project-helpers.ts";

test("hashes track static, web-only and shared worker sources independently", () => {
  const b = projectBox();
  try {
    const root = join(b.root, "src");
    cpSync(new URL("../src/", import.meta.url), root, { recursive: true });
    registerRuntime(b.dir, "web", {});
    registerRuntime(b.dir, "hub", {});
    const initial = versions(root);
    for (const hash of Object.values(initial)) assert.match(hash, /^[a-f0-9]{64}$/);
    assert.deepEqual(versions(root), initial);
    appendFileSync(join(root, "project/web/static/index.html"), " ");
    const staticUpdate = versions(root);
    assert.notEqual(staticUpdate.staticHash, initial.staticHash);
    assert.deepEqual({ ...staticUpdate, staticHash: initial.staticHash }, initial);
    appendFileSync(join(root, "project/web/server.ts"), " ");
    const changed = systemStatus(b.dir, root);
    assert.equal(changed.web.updateAvailable, true);
    assert.equal(changed.hub.updateAvailable, false);
    const webUpdate = versions(root);
    assert.notEqual(webUpdate.webCodeHash, staticUpdate.webCodeHash);
    assert.deepEqual({ ...webUpdate, webCodeHash: staticUpdate.webCodeHash }, staticUpdate);
    appendFileSync(join(root, "project/hub.ts"), " ");
    const hubUpdate = versions(root);
    assert.notEqual(hubUpdate.hubCodeHash, webUpdate.hubCodeHash);
    assert.deepEqual({ ...hubUpdate, hubCodeHash: webUpdate.hubCodeHash }, webUpdate);
    appendFileSync(join(root, "proc.ts"), " ");
    const codeUpdate = versions(root);
    assert.equal(codeUpdate.staticHash, webUpdate.staticHash);
    assert.notEqual(codeUpdate.hubCodeHash, hubUpdate.hubCodeHash);
    assert.notEqual(codeUpdate.webCodeHash, webUpdate.webCodeHash);
    appendFileSync(join(root, "new-worker-source.ts"), "export {};");
    const added = versions(root);
    assert.equal(added.staticHash, codeUpdate.staticHash);
    assert.notEqual(added.hubCodeHash, codeUpdate.hubCodeHash);
    assert.notEqual(added.webCodeHash, codeUpdate.webCodeHash);
  } finally {
    b.cleanup();
  }
});

test("runtime files are private, reject a recycled PID, and both CLI status commands report it", async () => {
  const b = projectBox();
  try {
    for (const target of ["hub", "web"] as const) {
      const stop = registerRuntime(b.dir, target, {});
      const dir = join(b.dir, "runtime");
      const path = join(dir, target + ".json");
      const entry = JSON.parse(readFileSync(path, "utf8"));
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.ok(processMatches(entry.pid, entry.processStart));
      for (const running of [true, false]) {
        if (!running)
          writeFileSync(path, JSON.stringify({ ...entry, processStart: "different birth" }));
        const output = join(b.root, "status");
        const fd = openSync(output, "w");
        const child = spawn(process.execPath, [cliPath, target, "status", "--json"], {
          env: b.env,
          stdio: ["ignore", fd, "inherit"],
        });
        closeSync(fd);
        assert.equal((await once(child, "exit"))[0], 0);
        const status = JSON.parse(readFileSync(output, "utf8"));
        assert.equal(status.running, running);
        assert.equal(status.generation, running ? entry.generation : null);
        assert.equal(status.currentCodeHash, entry.bootCodeHash);
      }
      stop();
    }
  } finally {
    b.cleanup();
  }
});

test("a reader during startup sees the supervisor PID before the ready handshake", async () => {
  const b = projectBox({ FAKE_DELAY_MS: "100" });
  try {
    const launching = newThread(b.dir, b.env, {
      project: "demo",
      agent: "codex",
      mode: "read-only",
      origin: "human",
      brief: "start",
    });
    const first = listRecords(b.dir)[0]!;
    assert.notEqual(first.pid, process.pid);
    assert.ok(processMatches(first.pid, first.processStart));
    assert.equal(refreshRecord(b.dir, first).status, "running");
    const created = await launching;
    assert.equal(readRecord(b.dir, created.casmId).pid, first.pid);
    await settle(b.dir);
    assert.notEqual(readRecord(b.dir, created.casmId).reason, "orphaned");
  } finally {
    b.cleanup();
  }
});

function requested(dir: string, title: string) {
  return append(dir, "demo", {
    kind: "thread.requested",
    origin: "agent",
    thread: "coord",
    agent: "codex",
    mode: "read-only",
    title,
    brief: title,
  });
}

test("one global thread slot limits dependency releases and requests while the coordinator starts and resumes", async () => {
  const b = projectBox();
  try {
    b.setResult("ok");
    const dep = "t-00000001";
    append(b.dir, "demo", {
      kind: "thread.created",
      origin: "human",
      thread: dep,
      casmId: randomUUID(),
      title: "dep",
    });
    append(b.dir, "demo", { kind: "thread.closed", origin: "human", thread: dep });
    const waiters = [];
    for (let i = 0; i < 2; i++)
      waiters.push(
        await newThread(b.dir, b.env, {
          project: "demo",
          agent: "codex",
          mode: "read-only",
          origin: "human",
          brief: "wait",
          after: [dep],
        }),
      );
    requested(b.dir, "request1");
    requested(b.dir, "request2");
    const first = say(b.dir, "demo", "wake", {}, human, false);
    initProject(b.dir, { name: "other", repo: b.repo });
    const otherHold = join(b.root, "hold-other");
    writeFileSync(otherHold, "");
    const other = await newThread(
      b.dir,
      { ...b.env, FAKE_HOLD_FILE: otherHold },
      {
        project: "other",
        agent: "codex",
        mode: "read-only",
        origin: "human",
        brief: "occupy",
      },
    );
    const hold = join(b.root, "hold-demo");
    const sweep = () =>
      runHub(b.dir, { ...b.env, FAKE_HOLD_FILE: hold }, { ...hubOnce, maxConcurrent: 1 });
    const fromRequests = () =>
      readEvents(b.dir, "demo").filter(
        (e) => e.kind === "thread.created" && e.requestSeq !== undefined,
      );
    const delivered = () =>
      readEvents(b.dir, "demo").filter((e) => e.kind === "delivered" && e.thread === "coord");
    writeFileSync(hold, "");
    await sweep();
    const initialTurn = delivered().at(-1)!;
    assert.equal(initialTurn.turn, 1);
    assert.ok(Array.isArray(initialTurn.seqs) && initialTurn.seqs.includes(first.seq));
    assert.equal(listRecords(b.dir).length, 2);
    assert.equal(fromRequests().length, 0);
    rmSync(otherHold);
    await until(() => readRecord(b.dir, other.casmId).status === "done", 5000);
    for (let i = 0; i < 4; i++) {
      writeFileSync(hold, "");
      const followup = i === 1 ? say(b.dir, "demo", "again", {}, human, false) : null;
      await sweep();
      assert.equal(waiters.filter((w) => findRecord(b.dir, w.handle)).length, Math.min(2, i + 1));
      assert.equal(fromRequests().length, Math.max(0, i - 1));
      if (followup) {
        const resumed = delivered().at(-1)!;
        assert.equal(resumed.casmId, initialTurn.casmId);
        assert.equal(resumed.turn, 2);
        assert.ok(Array.isArray(resumed.seqs) && resumed.seqs.includes(followup.seq));
      }
      rmSync(hold);
      await settle(b.dir);
    }
  } finally {
    b.cleanup();
  }
});

test("SIGTERM drains an in-flight wake, leaving its worker running and the next project queued", async () => {
  const b = projectBox({ FAKE_DELAY_MS: "1200" });
  try {
    initProject(b.dir, { name: "next", repo: b.repo });
    for (const project of ["demo", "next"])
      append(b.dir, project, { kind: "message", origin: "human", thread: "coord", text: "hello" });
    const hub = spawn(process.execPath, [cliPath, "hub", "run"], { env: b.env, stdio: "ignore" });
    const exited = once(hub, "exit");
    try {
      await until(() => readEvents(b.dir, "demo").some((e) => e.kind === "thread.created"), 5000);
      hub.kill("SIGTERM");
      assert.deepEqual(await exited, [0, null]);
      const events = readEvents(b.dir, "demo");
      const delivered = events.filter((e) => e.kind === "delivered");
      assert.equal(delivered.length, 1);
      const record = readRecord(b.dir, String(delivered[0]!.casmId));
      assert.equal(record.status, "running");
      assert.ok(processMatches(record.pid, record.processStart));
      assert.equal(
        readEvents(b.dir, "next").some((e) => e.kind === "thread.created"),
        false,
      );
      await settle(b.dir);
      assert.equal(readEvents(b.dir, "demo").filter((e) => e.kind === "turn.finished").length, 1);
    } finally {
      if (hub.exitCode === null && hub.signalCode === null) hub.kill();
    }
  } finally {
    b.cleanup();
  }
});

test("hub start selects the user unit on Linux and waits for runtime registration", async () => {
  const b = projectBox();
  const calls = join(b.root, "service-calls");
  const runtime = join(b.dir, "runtime/hub.json");
  let stop: (() => void) | undefined;
  try {
    writeFileSync(
      join(b.bin, "systemctl"),
      [
        "#!/bin/sh",
        'echo "$*" >> "$SERVICE_CALLS"',
        'case "$2" in',
        "  show) echo loaded ;;",
        '  start) exit "$START_EXIT" ;;',
        "esac",
      ].join("\n"),
      { mode: 0o700 },
    );
    const env = { ...b.env, SERVICE_CALLS: calls, START_EXIT: "0", INVOCATION_ID: "web" };
    if (process.platform === "linux") {
      await assert.rejects(
        startHub(b.dir, { ...env, START_EXIT: "1" }),
        /サービスを起動できませんでした/,
      );
      assert.equal(existsSync(runtime), false);
      writeFileSync(calls, "");
      const starting = startHub(b.dir, env);
      await until(() => readFileSync(calls, "utf8").includes("--user start casm-hub"), 5000);
      assert.equal(existsSync(runtime), false);
      await assert.rejects(startHub(b.dir, env), { exitCode: 4 });
      stop = registerRuntime(b.dir, "hub", env);
      await starting;
      assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [
        "--user show --property=LoadState --value casm-hub",
        "--user start casm-hub",
      ]);
      assert.equal(systemStatus(b.dir).hub.managed, true);
    } else {
      await startHub(b.dir, env);
      assert.equal(existsSync(calls), false);
      assert.equal(systemStatus(b.dir).hub.managed, false);
    }
  } finally {
    stop?.();
    if (existsSync(runtime)) {
      const owner = JSON.parse(readFileSync(runtime, "utf8"));
      if (processMatches(owner.pid, owner.processStart)) process.kill(owner.pid, "SIGTERM");
      await until(() => !existsSync(runtime), 5000);
    }
    b.cleanup();
  }
});

test("manual hub handoff confirms a different live generation and preserves startup arguments", async () => {
  const b = projectBox();
  const path = join(b.dir, "runtime/hub.json");
  const args = [
    cliPath,
    "hub",
    "run",
    "--project",
    "demo",
    "--max-concurrent",
    "1",
    "--max-human",
    "0",
    "--max-coordinators",
    "2",
  ];
  const child = spawn(process.execPath, args, { cwd: b.repo, env: b.env, stdio: "ignore" });
  const exited = once(child, "exit");
  try {
    await until(() => existsSync(path), 5000);
    const old = JSON.parse(readFileSync(path, "utf8"));
    const op = await restart(b.dir, "hub");
    assert.equal(op.state, "done");
    assert.deepEqual(await exited, [0, null]);
    const next = JSON.parse(readFileSync(path, "utf8"));
    assert.notEqual(next.generation, old.generation);
    assert.ok(processMatches(next.pid, next.processStart));
    assert.deepEqual(next.argv, args);
    assert.equal(next.maxHuman, 0);
    assert.equal(next.maxCoordinators, 2);
    assert.equal(next.cwd, b.repo);
    process.kill(next.pid, "SIGTERM");
    await until(() => !systemStatus(b.dir).hub.running, 5000);
  } finally {
    if (existsSync(path)) {
      const owner = JSON.parse(readFileSync(path, "utf8"));
      if (processMatches(owner.pid, owner.processStart)) process.kill(owner.pid, "SIGTERM");
      await until(() => !existsSync(path), 5000);
    }
    b.cleanup();
  }
});

test(
  "systemd scope launch, failed scope fallback and explicit opt-out each spawn one worker",
  { skip: process.platform !== "linux" && "Linux only" },
  async () => {
    const b = projectBox({ INVOCATION_ID: "test" });
    try {
      const scope = join(b.bin, "systemd-run");
      const marker = join(b.root, "scope-log");
      writeFileSync(
        scope,
        '#!/bin/sh\nprintf "%s\\n" "$*" >> "$SCOPE_LOG"\n[ "$FAIL_SCOPE" = 1 ] && exit 1\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n',
        { mode: 0o700 },
      );
      for (const extra of [{}, { FAIL_SCOPE: "1" }, { CASM_NO_SYSTEMD_SCOPE: "1" }]) {
        const thread = await newThread(
          b.dir,
          { ...b.env, SCOPE_LOG: marker, ...extra },
          {
            project: "demo",
            agent: "codex",
            mode: "read-only",
            origin: "human",
            brief: "scope",
          },
        );
        const record = readRecord(b.dir, thread.casmId);
        assert.notEqual(record.pid, process.pid);
        await settle(b.dir);
      }
      assert.equal(b.logs().length, 3);
      const calls = readFileSync(marker, "utf8").trim().split("\n");
      assert.equal(calls.length, 2);
      assert.ok(calls.every((line) => line.startsWith("--user --scope --quiet --collect -- ")));
    } finally {
      b.cleanup();
    }
  },
);

test("competing processes reclaim a dead keyed lock without removing a successor", async () => {
  const b = projectBox();
  try {
    const state = new URL("../src/state.ts", import.meta.url).href;
    const dead = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import {acquireKeyedLock} from ${JSON.stringify(state)};
      acquireKeyedLock(process.argv[1], "restart-hub");
    `,
        b.dir,
      ],
      { env: b.env, stdio: "ignore" },
    );
    assert.equal((await once(dead, "exit"))[0], 0);
    const contenders = Array.from({ length: 8 }, () => {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import {acquireKeyedLock} from ${JSON.stringify(state)};
        import {unlinkSync, writeFileSync} from "node:fs";
        import {setTimeout} from "node:timers/promises";
        const [dir, marker] = process.argv.slice(1);
        const release = acquireKeyedLock(dir, "restart-hub");
        writeFileSync(marker, "", {flag:"wx"});
        await setTimeout(25);
        unlinkSync(marker);
        release();
      `,
          b.dir,
          join(b.root, "critical-section"),
        ],
        { env: b.env, stdio: "ignore" },
      );
      return once(child, "exit");
    });
    for (const [code] of await Promise.all(contenders)) assert.equal(code, 0);
  } finally {
    b.cleanup();
  }
});

test("a service-managed hub asked to restart exits so its manager starts it again", async () => {
  const b = projectBox({
    INVOCATION_ID: "test",
    XPC_SERVICE_NAME: "test",
    CASM_NO_SYSTEMD_SCOPE: "1",
  });
  const path = join(b.dir, "runtime/hub.json");
  const hub = spawn(process.execPath, [cliPath, "hub", "run"], { env: b.env, stdio: "ignore" });
  const exited = once(hub, "exit");
  try {
    await until(() => existsSync(path), 5000);
    const record = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(record.managed, true);
    prepareRestart(b.dir, "hub", record.generation, randomUUID()).dispatch();
    assert.deepEqual(await exited, [RELAUNCH_EXIT, null]);
  } finally {
    if (hub.exitCode === null && hub.signalCode === null) {
      hub.kill();
      await exited;
    }
    b.cleanup();
  }
});

test("a slow managed shutdown still requests relaunch after the observation deadline", (t) => {
  const b = projectBox();
  try {
    const stop = registerRuntime(b.dir, "hub", { INVOCATION_ID: "test", XPC_SERVICE_NAME: "test" });
    const generation = systemStatus(b.dir).hub.generation;
    t.mock.method(process, "kill", () => true);
    prepareRestart(b.dir, "hub", generation, randomUUID()).dispatch();
    const later = Date.now() + 60_000;
    t.mock.method(Date, "now", () => later);
    assert.equal(systemStatus(b.dir).hub.restarting, false);
    assert.equal(stop(), true);
  } finally {
    b.cleanup();
  }
});
