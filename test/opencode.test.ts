import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { opencode } from "../src/adapters/opencode.ts";
import { DEFAULT_INSTRUCTIONS, withoutSecrets } from "../src/profile.ts";
import { start, sessionOutput } from "../src/run.ts";
import { agySandboxPlan, bwrapArgs, hiddenStateDir, seatbeltProfile } from "../src/sandbox.ts";
import type { SessionOutput } from "../src/run.ts";
import { cli, sandbox } from "./helpers.ts";

const MODEL = "opencode-go/deepseek-v4.1-flash#high";
const IDENTITY = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};
const tool = (name: string, input: object) => ({
  type: "tool_use",
  sessionID: "ses_1",
  part: { tool: name, callID: name, state: { status: "completed", input } },
});
const text = (value: string) => ({ type: "text", sessionID: "ses_1", part: { text: value } });
const line = (body: string) => `@agent-board ${JSON.stringify({ kind: "finding", body })}`;

test("opencode workers take only OpenCode Go models", async () => {
  const box = sandbox();
  try {
    for (const model of [
      [],
      ["--model", "opencode/glm-5.3-flash-free"],
      ["--model", "opencode-go/"],
    ]) {
      const run = await cli(box.env, ["spawn", "opencode", "--read-only", ...model, "--", "hi"]);
      assert.equal(run.code, 2);
      assert.match(run.stderr, /free models and Sarashina are refused/);
    }
    assert.equal(box.logs().length, 0);
  } finally {
    box.cleanup();
  }
});

test(
  "a read-only opencode worker runs the reader agent with casm's config and no secrets",
  { timeout: 10000 },
  async () => {
    const box = sandbox({
      FAKE_NATIVE_ID: "ses_abc",
      FAKE_API_TOKEN: "s3cret",
      CASM_API_TOKEN: "fake-old",
      PEDUM_API_TOKEN: "fake-new",
    });
    try {
      const run = await cli(box.env, [
        "spawn",
        "opencode",
        "--read-only",
        "--model",
        MODEL,
        "--",
        "調べて",
      ]);
      assert.equal(run.code, 0, run.stderr);
      const session = JSON.parse(run.stdout) as SessionOutput;
      assert.equal(session.handle, "opencode:ses_abc");
      assert.equal(session.status, "done");
      const log = box.logs()[0]!;
      assert.deepEqual(log.args.slice(0, 9), [
        "run",
        "--standalone",
        "--format",
        "json",
        "--agent",
        "casm-reader",
        "--auto",
        "-m",
        MODEL,
      ]);
      assert.equal(log.args.at(-2), "--");
      assert.equal(log.args.at(-1), `${DEFAULT_INSTRUCTIONS}\n\n調べて`);
      assert.equal(session.result, log.args.at(-1));
      assert.equal(log.configHome, join(box.dir, "opencode-config"));
      assert.equal(log.disableClaude, "1");
      assert.equal(log.secret, undefined);
      assert.equal(log.casmApiToken, undefined);
      assert.equal(log.pedum.apiToken, undefined);
      assert.equal(log.pedum.self, log.self);
      // Read-only needs no sandbox: the reader agent has neither bash nor edits.
      assert.equal(box.bwrapLogs().length, 0);
      const config = JSON.parse(
        readFileSync(join(box.dir, "opencode-config", "opencode", "opencode.json"), "utf8"),
      ) as { agent: Record<string, { permission: Record<string, string> }> };
      const reader = config.agent["casm-reader"]!.permission;
      assert.equal(reader["*"], "deny");
      assert.equal(reader.bash, undefined);
      assert.equal(reader.edit, undefined);
      assert.equal(reader.external_directory, "deny");
      assert.equal(config.agent["casm-worker"]!.permission.bash, "allow");

      // resume continues the session and sends the prompt alone.
      const next = await cli(box.env, ["resume", session.handle, "--", "続き"]);
      assert.equal(next.code, 0, next.stderr);
      const args = box.logs()[1]!.args;
      assert.equal(args[args.indexOf("--session") + 1], "ses_abc");
      assert.equal(args.at(-1), "続き");
    } finally {
      box.cleanup();
    }
  },
);

test("an opencode worker writes only on an OS whose sandbox is checked", async () => {
  const box = sandbox({ ...IDENTITY, FAKE_VERSION: "opencode v2.2.4" });
  const confined =
    opencode.capabilities.writeConfined[process.platform === "darwin" ? "darwin" : "linux"];
  const saved = confined.verifiedVersion;
  confined.verifiedVersion = null;
  try {
    const repo = join(box.root, "repo");
    mkdirSync(repo);
    for (const args of [
      ["init", "-q"],
      ["commit", "-q", "--allow-empty", "-m", "base"],
    ])
      spawnSync("git", ["-C", repo, ...args], { env: { ...process.env, ...IDENTITY } });
    // In-process start: the cli() helper runs a child process that would not see the
    // nulled verifiedVersion above.
    await assert.rejects(
      start(
        { agent: "opencode", mode: "worktree", model: MODEL, cwd: repo, prompt: "x" },
        box.env,
        box.dir,
      ),
      { exitCode: 5 },
    );
  } finally {
    confined.verifiedVersion = saved;
    box.cleanup();
  }
});

test(
  "a writing opencode worker runs inside bwrap with its worktree writable",
  { timeout: 10000 },
  async (t) => {
    if (process.platform !== "linux") return t.skip("bwrap is Linux only");
    const box = sandbox({ ...IDENTITY, FAKE_VERSION: "opencode v2.2.5", FAKE_WRITE: "out.txt" });
    const confined = opencode.capabilities.writeConfined.linux;
    const saved = confined.verifiedVersion;
    confined.verifiedVersion = "opencode v2.2.5";
    try {
      mkdirSync(join(box.root, ".ssh"));
      writeFileSync(join(box.root, ".netrc"), "machine x\n");
      const repo = join(box.root, "repo");
      mkdirSync(repo);
      for (const args of [
        ["init", "-q"],
        ["commit", "-q", "--allow-empty", "-m", "base"],
      ])
        spawnSync("git", ["-C", repo, ...args], { env: { ...process.env, ...IDENTITY } });
      const record = await start(
        { agent: "opencode", mode: "worktree", model: MODEL, cwd: repo, prompt: "直して" },
        box.env,
        box.dir,
      );
      const session = sessionOutput(record);
      assert.equal(session.status, "done", session.reason ?? "");
      assert.equal(session.worktree!.commits, 1);
      const args = box.bwrapLogs()[0]!;
      const tree = session.worktree!.path;
      const pairs = (flag: string) =>
        args.flatMap((value, index) => (value === flag ? [args[index + 1]!] : []));
      assert.deepEqual(args.slice(2, 5), ["--ro-bind", "/", "/"]);
      assert(pairs("--tmpfs").includes(join(box.root, ".ssh")));
      // The box's XDG_STATE_HOME is not the default, so the state directory is hidden by path.
      assert(pairs("--tmpfs").includes(box.dir));
      assert(args.join(" ").includes(`--ro-bind /dev/null ${join(box.root, ".netrc")}`));
      assert(pairs("--bind").includes(tree));
      assert(pairs("--ro-bind").includes(join(box.dir, "opencode-config")));
      assert(pairs("--bind").includes(join(box.root, ".local", "share", "opencode")));
      const command = args.slice(args.indexOf("--") + 1);
      assert.equal(command[0], "opencode");
      assert.equal(command[command.indexOf("--agent") + 1], "casm-worker");
    } finally {
      confined.verifiedVersion = saved;
      box.cleanup();
    }
  },
);

test("opencode entries are tier 1 unless the worker read outside content", async () => {
  for (const [events, tainted] of [
    [
      [tool("read", { filePath: "a" }), tool("bash", { command: "rg foo" }), text(line("a"))],
      false,
    ],
    [[tool("webfetch", { url: "https://x" }), text(line("b"))], true],
    [[tool("bash", { command: "git log && curl -s x" }), text(line("c"))], true],
  ] as const) {
    const box = sandbox({ AGENT_BOARD: "b1", FAKE_EVENTS: JSON.stringify(events) });
    try {
      const record = await start(
        { agent: "opencode", model: MODEL, prompt: "p", cwd: box.root, board: "write" },
        box.env,
        box.dir,
      );
      assert.equal(record.board!.written, 1);
      const relay = box.boardLogs().find((log) => log.command === "relay")!;
      assert.equal(relay.args.includes("--tainted"), tainted, JSON.stringify(events));
    } finally {
      box.cleanup();
    }
  }
});

test("opencode output: text parts join, sessionID is taken, an error event fails", () => {
  const out = [
    JSON.stringify({ type: "step_start", sessionID: "ses_1", part: {} }),
    JSON.stringify(text("one")),
    JSON.stringify(text("two")),
  ].join("\n");
  assert.deepEqual(opencode.parse(out, 0), {
    nativeId: "ses_1",
    result: "one\n\ntwo",
    status: "done",
    reason: null,
  });
  const failed = opencode.parse(
    `${out}\n${JSON.stringify({ type: "error", error: { data: { message: "quota" } } })}`,
    0,
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "quota");
  assert.equal(opencode.parse("", 1, "ses_9").status, "failed");
});

test("sandbox plans: hidden places, writable places, and the macOS profile", () => {
  const plan = {
    home: "/h",
    writable: ["/h/.local/share/opencode"],
    exposedReadOnly: ["/h/.local/state/casm/opencode-config"],
    exposedWritable: ["/h/.local/state/casm/worktrees/w"],
    hiddenExtra: [],
  };
  const args = bwrapArgs(plan, ["run"], "opencode");
  assert.deepEqual(args.slice(-3), ["--", "opencode", "run"]);
  const profile = seatbeltProfile(plan);
  assert.match(profile, /\(deny file-write\*\)/);
  assert.match(profile, /\(deny file-read\* .*"\/h\/\.ssh"/);
  assert.match(profile, /\(allow file-write\* \(subpath "\/h\/\.local\/share\/opencode"\)/);
  assert.match(profile, /"\/h\/\.local\/state\/casm\/worktrees\/w"/);
  assert.deepEqual(
    Object.keys(
      withoutSecrets({
        PATH: "/b",
        GITHUB_TOKEN: "x",
        SSH_AUTH_SOCK: "/s",
        CASM_SELF: "a",
        AWS_SECRET_ACCESS_KEY: "k",
      }),
    ),
    ["PATH", "CASM_SELF"],
  );
});

test("custom XDG_STATE_HOME is hidden", () => {
  const home = "/home/u";
  assert.deepEqual(hiddenStateDir(home, "/home/u/.local/state/casm"), []);
  assert.deepEqual(hiddenStateDir(home, "/home/u/.local/state/pedum"), []);
  for (const name of ["casm", "pedum"]) {
    assert.deepEqual(hiddenStateDir(home, "/tmp/x/state/" + name), [
      "/tmp/x/state/casm",
      "/tmp/x/state/pedum",
    ]);
  }
  const plan = agySandboxPlan(home, "/tmp/x/state/casm", "/tmp/agy", "/repo", false, {});
  assert(plan.hiddenExtra.includes("/tmp/x/state/casm"));
  assert(plan.hiddenExtra.includes("/tmp/x/state/pedum"));
  assert(seatbeltProfile(plan).includes("/home/u/.local/state/pedum"));
});
