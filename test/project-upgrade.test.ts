import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { serviceRestart, unitOf, versions } from "../src/project/runtime.ts";
import { confirmUpgrade, upgrade } from "../src/project/upgrade.ts";
import { atomicWrite, ensurePrivateSubdir, processStart } from "../src/state.ts";
import { git, sandbox } from "./helpers.ts";

const read = (text: string) => () => text;
const never = () => assert.fail("must not restart");
// Reports every probed unit as inactive and records the probes in order.
const inactive = (probed: string[][]) => (command: string, args: string[]) => {
  probed.push([command, ...args]);
  return { status: 3, stderr: "" };
};
// Runs fn with process.platform reported as linux, so the systemd-only branch runs on any host.
async function onLinux<T>(fn: () => Promise<T>): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
}

test("unitOf names the service a process runs in from its cgroup", () => {
  assert.equal(
    unitOf(
      1,
      read("0::/user.slice/user-1000.slice/user@1000.service/app.slice/casm-hub.service\n"),
    ),
    "casm-hub.service",
  );
  assert.equal(
    unitOf(1, read("12:pids:/\n1:name=systemd:/user.slice/user@1000.service/casm-web.service\n")),
    "casm-web.service",
  );
  assert.equal(unitOf(1, read("0::/user.slice/user-1000.slice/session-3.scope\n")), null);
  assert.equal(unitOf(1, read("0::/user.slice/user-1000.slice/user@1000.service\n")), null);
  assert.equal(
    unitOf(1, () => {
      throw new Error("ENOENT");
    }),
    null,
  );
});

// A stand-in for a service-managed web or hub: a live process with a runtime record.
function fakeRuntime(dir: string, target: "web" | "hub", fields: Record<string, unknown>) {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  const record = {
    target,
    pid: child.pid,
    processStart: processStart(child.pid!),
    generation: randomUUID(),
    bootCodeHash: "old",
    gitHead: "0000000",
    startedAt: new Date().toISOString(),
    managed: true,
    argv: [],
    cwd: "/",
    ...fields,
  };
  atomicWrite(join(ensurePrivateSubdir(dir, "runtime"), `${target}.json`), JSON.stringify(record));
  return { child, record };
}

test("serviceRestart restarts a managed runtime through its service manager", async () => {
  const b = sandbox();
  const started: ReturnType<typeof fakeRuntime>[] = [];
  try {
    const old = fakeRuntime(b.dir, "hub", { service: "casm-hub.service" });
    started.push(old);
    const calls: string[][] = [];
    const result = await serviceRestart(b.dir, "hub", {
      onlyIfStale: true,
      run: (command, args) => {
        calls.push([command, ...args]);
        if (args[0] === "print") return { status: 0, stderr: "" };
        old.child.kill();
        started.push(fakeRuntime(b.dir, "hub", { service: "casm-hub.service" }));
        return { status: 0, stderr: "" };
      },
    });
    assert.equal(result.state, "restarted");
    assert.equal(result.generation, started[1]!.record.generation);
    assert.deepEqual(
      calls,
      process.platform === "darwin"
        ? [
            ["launchctl", "print", `gui/${process.getuid!()}/casm-hub.service`],
            ["launchctl", "kickstart", "-k", `gui/${process.getuid!()}/casm-hub.service`],
          ]
        : [["systemctl", "--user", "restart", "casm-hub.service"]],
    );
  } finally {
    for (const { child } of started) child.kill();
    b.cleanup();
  }
});

test(
  "serviceRestart restarts a launch agent loaded in the user domain there",
  { skip: process.platform !== "darwin" && "macOS only" },
  async () => {
    const b = sandbox();
    const started: ReturnType<typeof fakeRuntime>[] = [];
    const service = "com.example.casm-hub";
    const loaded = `user/${process.getuid!()}/${service}`;
    try {
      const old = fakeRuntime(b.dir, "hub", { service });
      started.push(old);
      const result = await serviceRestart(b.dir, "hub", {
        run: (_command, args) => {
          if (args.at(-1) !== loaded) return { status: 125, stderr: "no such domain" };
          if (args[0] === "kickstart") {
            old.child.kill();
            started.push(fakeRuntime(b.dir, "hub", { service }));
          }
          return { status: 0, stderr: "" };
        },
      });
      assert.equal(result.state, "restarted");
      assert.equal(result.generation, started[1]!.record.generation);
    } finally {
      for (const { child } of started) child.kill();
      b.cleanup();
    }
  },
);

test("serviceRestart skips a stopped or current runtime and reports a failed manager", async () => {
  const b = sandbox();
  const started: ReturnType<typeof fakeRuntime>[] = [];
  try {
    const probed: string[][] = [];
    const stopped = await onLinux(() => serviceRestart(b.dir, "web", { run: inactive(probed) }));
    assert.deepEqual(stopped, {
      target: "web",
      state: "stopped",
      generation: null,
    });
    // Without a runtime record, both unit spellings are probed once each, the old one first.
    assert.deepEqual(probed, [
      ["systemctl", "--user", "is-active", "--quiet", "casm-web.service"],
      ["systemctl", "--user", "is-active", "--quiet", "pedum-web.service"],
    ]);
    started.push(
      fakeRuntime(b.dir, "web", {
        service: "casm-web.service",
        bootCodeHash: versions().webCodeHash,
      }),
    );
    const current = await serviceRestart(b.dir, "web", { onlyIfStale: true, run: never });
    assert.equal(current.state, "current");
    await assert.rejects(
      serviceRestart(b.dir, "web", { run: () => ({ status: 1, stderr: "Unit not found." }) }),
      /failed: Unit not found\./,
    );
  } finally {
    for (const { child } of started) child.kill();
    b.cleanup();
  }
});

test(
  "serviceRestart restarts an active casm-<target>.service that left no runtime record",
  { skip: process.platform !== "linux" && "Linux only" },
  async () => {
    const b = sandbox();
    const started: ReturnType<typeof fakeRuntime>[] = [];
    try {
      const calls: string[][] = [];
      const result = await serviceRestart(b.dir, "hub", {
        run: (command, args) => {
          calls.push([command, ...args]);
          if (args[1] === "restart") started.push(fakeRuntime(b.dir, "hub", {}));
          return { status: 0, stderr: "" };
        },
      });
      assert.equal(result.state, "restarted");
      assert.equal(result.generation, started[0]!.record.generation);
      assert.deepEqual(calls, [
        ["systemctl", "--user", "is-active", "--quiet", "casm-hub.service"],
        ["systemctl", "--user", "restart", "casm-hub.service"],
      ]);
    } finally {
      for (const { child } of started) child.kill();
      b.cleanup();
    }
  },
);

test("upgrade pulls fast-forward, installs and builds, then leaves stopped runtimes alone", async () => {
  const b = sandbox();
  try {
    const gitEnv = {
      ...b.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    };
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { env: gitEnv, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const origin = join(b.root, "origin");
    const clone = join(b.root, "clone");
    git("init", "--initial-branch=main", "--quiet", origin);
    writeFileSync(join(origin, "a"), "1");
    git("-C", origin, "add", "a");
    git("-C", origin, "commit", "--quiet", "-m", "one");
    git("clone", "--quiet", origin, clone);
    const from = git("-C", clone, "rev-parse", "--short", "HEAD");
    writeFileSync(join(origin, "a"), "2");
    git("-C", origin, "commit", "--quiet", "-am", "two");
    const to = git("-C", origin, "rev-parse", "--short", "HEAD");
    const log = join(b.root, "pnpm-log");
    writeFileSync(join(b.bin, "pnpm"), `#!/bin/sh\necho "$*" >> "${log}"\n`, { mode: 0o700 });

    const result = await upgrade(b.dir, { pull: true, root: clone, env: gitEnv });
    assert.deepEqual(result, {
      from,
      to,
      web: { target: "web", state: "stopped", generation: null },
      hub: { target: "hub", state: "stopped", generation: null },
    });
    assert.equal(readFileSync(log, "utf8"), "install --frozen-lockfile\nrun build:web\n");

    writeFileSync(join(b.bin, "pnpm"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await assert.rejects(
      upgrade(b.dir, { pull: false, root: clone, env: gitEnv }),
      /pnpm install --frozen-lockfile failed/,
    );
  } finally {
    b.cleanup();
  }
});

for (const compatible of [true, false]) {
  test("upgrade rollback after build failure, compatible=" + compatible, async (t) => {
    const b = sandbox();
    t.after(b.cleanup);
    const origin = join(b.root, "origin");
    const root = join(b.root, "runtime");
    git(b.root, "init", "--initial-branch=main", origin);
    mkdirSync(join(origin, "src/project"), { recursive: true });
    const contract = join(origin, "src/project/rollback-version");
    writeFileSync(contract, "1");
    git(origin, "add", ".");
    git(origin, "commit", "-m", "old");
    git(b.root, "clone", origin, root);
    const old = git(root, "rev-parse", "HEAD");
    writeFileSync(contract, compatible ? "1" : "2");
    writeFileSync(join(origin, "new"), "update");
    git(origin, "add", ".");
    git(origin, "commit", "-m", "new");
    const updated = git(origin, "rev-parse", "HEAD");
    const pnpm = join(b.bin, "pnpm");
    writeFileSync(pnpm, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const options = { root, env: b.env };
    await assert.rejects(upgrade(b.dir, { ...options, pull: true }), /pnpm install/);
    assert.equal(git(root, "rev-parse", "HEAD"), updated);
    const restore = () => upgrade(b.dir, { ...options, pull: false, rollback: true });
    writeFileSync(pnpm, "#!/bin/sh\nexit 0\n");
    if (compatible) {
      writeFileSync(join(root, "new"), "local edit");
      await assert.rejects(restore(), /未保存/);
      assert.equal(readFileSync(join(root, "new"), "utf8"), "local edit");
      writeFileSync(join(root, "new"), "update");
      await restore();
      assert.equal(git(root, "rev-parse", "HEAD"), old);
      assert.equal(git(origin, "rev-parse", "HEAD"), updated);
      await assert.rejects(restore(), /復旧先/);
      git(root, "switch", "-c", "develop");
      await assert.rejects(upgrade(b.dir, { ...options, pull: true }), /main/);
    } else {
      await assert.rejects(restore(), /互換性/);
      assert.equal(git(root, "rev-parse", "HEAD"), updated);
    }
  });
}

test("upgrade checks the running generation and code even after restart returned", () => {
  const restarted = {
    target: "hub",
    generation: "new",
    state: "restarted",
    via: "handoff",
  } as const;
  const ready = { generation: "new", running: true, restarting: false, updateAvailable: false };
  assert.equal(confirmUpgrade(restarted, true, ready), restarted);
  for (const change of [
    { generation: "old" },
    { running: false },
    { restarting: true },
    { updateAvailable: true },
  ])
    assert.equal(confirmUpgrade(restarted, true, { ...ready, ...change }).state, "failed");
  const stopped = { target: "web", state: "stopped", generation: null } as const;
  assert.equal(
    confirmUpgrade(stopped, true, { ...ready, generation: null, running: false }).state,
    "failed",
  );
});
