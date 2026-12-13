import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { deriveAll } from "../src/project/derive.ts";
import { append, appendEvents, initProject, readConfig, readEvents } from "../src/project/store.ts";
import { acquireKeyedLock } from "../src/state.ts";
import { cli, initGitRepo, sandbox } from "./helpers.ts";

function repoIn(box: ReturnType<typeof sandbox>): string {
  const repo = join(box.root, "repo");
  mkdirSync(repo);
  initGitRepo(repo, box.env);
  return repo;
}

test("init creates a private project directory", async () => {
  const box = sandbox();
  try {
    const repo = repoIn(box);
    const out = await cli(box.env, ["project", "init", "demo", "--cwd", repo]);
    assert.equal(out.code, 0, out.stderr);
    const result = JSON.parse(out.stdout) as { project: string; dir: string };
    assert.equal(result.project, "demo");
    assert.equal(statSync(result.dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(result.dir, "events.jsonl")).mode & 0o777, 0o600);
    const config = JSON.parse(readFileSync(join(result.dir, "project.json"), "utf8"));
    assert.equal(config.schemaVersion, 1);
    assert.equal(config.coordinator, "claude");
    assert.deepEqual(config.agents, ["claude", "codex", "opencode", "agy"]);
    assert.equal(Object.hasOwn(config, "dailyThreads"), false);
    assert.deepEqual(config.autonomy, { coordinatorTurns: 10, threadSendsPerDay: 20 });
    assert.equal(config.repo, repo);
  } finally {
    box.cleanup();
  }
});

test("init rejects a bad or existing name", async () => {
  const box = sandbox();
  try {
    const repo = repoIn(box);
    for (const name of ["Demo", "-x", "a".repeat(41)])
      assert.equal((await cli(box.env, ["project", "init", name, "--cwd", repo])).code, 2, name);
    assert.equal((await cli(box.env, ["project", "init", "demo", "--cwd", repo])).code, 0);
    assert.equal((await cli(box.env, ["project", "init", "demo", "--cwd", repo])).code, 2);
  } finally {
    box.cleanup();
  }
});

test("init requires --cwd outside the state directory", async () => {
  const box = sandbox();
  try {
    const repo = repoIn(box);
    assert.equal((await cli(box.env, ["project", "init", "demo"])).code, 2);
    assert.equal((await cli(box.env, ["project", "init", "a", "--cwd", box.root])).code, 2);
    mkdirSync(box.dir, { recursive: true, mode: 0o700 });
    assert.equal((await cli(box.env, ["project", "init", "b", "--cwd", box.dir])).code, 2);
    assert.equal(
      (await cli(box.env, ["project", "init", "c", "--cwd", repo, "--coordinator", "opencode"]))
        .code,
      2,
    );
    const agyCoord = await cli(box.env, [
      "project",
      "init",
      "e",
      "--cwd",
      repo,
      "--coordinator",
      "agy",
      "--coordinator-model",
      "gemini-4-carbon-high",
    ]);
    assert.equal(agyCoord.code, 0, agyCoord.stderr);
    assert.equal(readConfig(box.dir, "e").coordinatorModel, "gemini-4-carbon-high");
    assert.equal(
      (await cli(box.env, ["project", "init", "d", "--cwd", repo, "--agents", "codex,foo"])).code,
      2,
    );
  } finally {
    box.cleanup();
  }
});

test("every command rejects ../ names", async () => {
  const box = sandbox();
  try {
    const repo = repoIn(box);
    initProject(box.dir, { name: "demo", repo });
    const cases = [
      ["inbox", "../x"],
      ["thread", "read", "demo", "../t"],
      ["answer", "demo", "c-0", "1"],
      ["hub", "run", "--project", "../x", "--once"],
      ["say", "../x", "--", "hi"],
      ["thread", "send", "demo", "t-../../x", "--", "hi"],
    ];
    for (const args of cases) assert.equal((await cli(box.env, args)).code, 2, args.join(" "));
    assert.equal(existsSync(join(box.dir, "x")), false);
  } finally {
    box.cleanup();
  }
});

test("a symlinked project directory is refused", () => {
  const box = sandbox();
  try {
    const repo = repoIn(box);
    initProject(box.dir, { name: "demo", repo });
    const projects = join(box.dir, "projects");
    renameSync(join(projects, "demo"), join(projects, "real"));
    symlinkSync(join(projects, "real"), join(projects, "demo"));
    assert.throws(
      () =>
        append(box.dir, "demo", { kind: "message", origin: "human", thread: "coord", text: "x" }),
      {
        exitCode: 3,
      },
    );
  } finally {
    box.cleanup();
  }
});

test("keyed locks retry quietly and keep the plain lock unchanged", async () => {
  const box = sandbox();
  try {
    mkdirSync(box.dir, { recursive: true, mode: 0o700 });
    chmodSync(box.dir, 0o700);
    const release = acquireKeyedLock(box.dir, "project:demo");
    assert.throws(() => acquireKeyedLock(box.dir, "project:demo", { attempts: 2, retryMs: 1 }), {
      exitCode: 4,
    });
    release();
    const state = JSON.stringify(new URL("../src/state.ts", import.meta.url).href);
    const holder = `import { acquireKeyedLock } from ${state}; const r = acquireKeyedLock(${JSON.stringify(box.dir)}, "project:demo"); process.stdout.write("held\\n"); setTimeout(r, 80);`;
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["--input-type=module", "-e", holder], {
      env: box.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    const started = Date.now();
    acquireKeyedLock(box.dir, "project:demo")();
    assert(Date.now() - started >= 30);
    await new Promise((resolve) => child.once("close", resolve));
    assert.equal(stderr, "");
    // A lock left by a dead process is taken over.
    const dead = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { acquireKeyedLock } from ${state}; acquireKeyedLock(${JSON.stringify(box.dir)}, "project:demo");`,
      ],
      { env: box.env },
    );
    assert.equal(dead.status, 0);
    acquireKeyedLock(box.dir, "project:demo", { attempts: 3, retryMs: 1 })();
    // A lock whose owner never reached the disk (an empty file after a crash) is taken over.
    const lockPath = join(box.dir, "locks", "project_demo");
    writeFileSync(lockPath, "", { mode: 0o600 });
    acquireKeyedLock(box.dir, "project:demo", { attempts: 3, retryMs: 1 })();
    assert.throws(() => acquireKeyedLock(box.dir, "Bad Key"), { exitCode: 2 });
  } finally {
    box.cleanup();
  }
});

test("concurrent appends keep seq unique and gapless", async () => {
  const box = sandbox();
  try {
    const repo = repoIn(box);
    initProject(box.dir, { name: "demo", repo });
    const store = new URL("../src/project/store.ts", import.meta.url).href;
    const script = `import { append } from ${JSON.stringify(store)}; for (let i = 0; i < 25; i++) append(${JSON.stringify(box.dir)}, "demo", { kind: "message", origin: "human", thread: "coord", text: String(i) });`;
    const { spawn } = await import("node:child_process");
    await Promise.all(
      Array.from(
        { length: 8 },
        () =>
          new Promise<void>((resolve, reject) => {
            const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
              env: box.env,
              stdio: "ignore",
            });
            child.once("error", reject);
            child.once("close", (code) =>
              code === 0 ? resolve() : reject(new Error(`exit ${code}`)),
            );
          }),
      ),
    );
    const events = readEvents(box.dir, "demo");
    assert.equal(events.length, 200);
    assert.deepEqual(
      events.map((e) => e.seq),
      Array.from({ length: 200 }, (_, i) => i + 1),
    );
  } finally {
    box.cleanup();
  }
});

test("a half-written last line is ignored and replaced on the next append", () => {
  const box = sandbox();
  try {
    const repo = repoIn(box);
    const { dir } = initProject(box.dir, { name: "demo", repo });
    append(box.dir, "demo", { kind: "message", origin: "human", thread: "coord", text: "a" });
    appendFileSync(join(dir, "events.jsonl"), '{"seq":');
    assert.equal(readEvents(box.dir, "demo").length, 1);
    append(box.dir, "demo", { kind: "message", origin: "human", thread: "coord", text: "b" });
    const raw = readFileSync(join(dir, "events.jsonl"), "utf8");
    assert.equal(raw.includes('{"seq":\n'), false);
    assert.deepEqual(
      readEvents(box.dir, "demo").map((e) => [e.seq, e.text]),
      [
        [1, "a"],
        [2, "b"],
      ],
    );
    appendFileSync(join(dir, "events.jsonl"), "not json\n");
    append(box.dir, "demo", { kind: "message", origin: "human", thread: "coord", text: "c" });
    appendFileSync(join(dir, "events.jsonl"), "not json\n{}\n");
    assert.throws(() => readEvents(box.dir, "demo"), { exitCode: 3 });
  } finally {
    box.cleanup();
  }
});

test("unknown kinds and newer versions are skipped", () => {
  const box = sandbox();
  try {
    const repo = repoIn(box);
    initProject(box.dir, { name: "demo", repo });
    appendEvents(box.dir, "demo", () => [
      { kind: "future.kind", origin: "hub", thread: "coord", text: "x" },
    ]);
    const { dir } = { dir: join(box.dir, "projects", "demo") };
    appendFileSync(
      join(dir, "events.jsonl"),
      `${JSON.stringify({ v: 2, seq: 2, at: new Date().toISOString(), kind: "message", origin: "human", thread: "coord", text: "v2" })}\n`,
    );
    append(box.dir, "demo", { kind: "message", origin: "human", thread: "coord", text: "v1" });
    const coord = deriveAll(readEvents(box.dir, "demo"), () => null).find(
      (v) => v.thread === "coord",
    )!;
    assert.deepEqual(
      coord.undelivered.map((e) => e.text),
      ["v1"],
    );
    assert.equal(readEvents(box.dir, "demo").at(-1)!.seq, 3);
  } finally {
    box.cleanup();
  }
});
