import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { serviceRestart, unitOf, versions } from "../src/project/runtime.ts";
import { upgrade } from "../src/project/upgrade.ts";
import { atomicWrite, ensurePrivateSubdir, processStart } from "../src/state.ts";
import { sandbox } from "./helpers.ts";

const read = (text: string) => () => text;
const never = () => assert.fail("must not restart");
const inactive = (command: string, args: string[]) => {
  assert.deepEqual(
    [command, ...args],
    ["systemctl", "--user", "is-active", "--quiet", "casm-web.service"],
  );
  return { status: 3, stderr: "" };
};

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
  { skip: process.platform !== "darwin" },
  async () => {
    const b = sandbox();
    const started: ReturnType<typeof fakeRuntime>[] = [];
    const service = "com.berlysia.casm-hub";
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
    assert.deepEqual(await serviceRestart(b.dir, "web", { run: inactive }), {
      target: "web",
      state: "stopped",
      generation: null,
    });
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
  { skip: process.platform !== "linux" },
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
    git("init", "--quiet", origin);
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
