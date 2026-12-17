import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  agy,
  AGY_READONLY_ALLOW_RULES,
  AGY_READONLY_DENY_RULES,
  AGY_WRITE_ALLOW_RULES,
} from "../src/adapters/agy.ts";
import { alwaysTainted, taints } from "../src/board.ts";
import { agyEnv, prepareAgyStateDir } from "../src/profile.ts";
import { sweep } from "../src/project/hub.ts";
import { unchangedWorktree } from "../src/project/handoff.ts";
import { append, readEvents } from "../src/project/store.ts";
import { newThread, recordLookup, threadView } from "../src/project/thread.ts";
import { cancel, resume, sessionOutput, start } from "../src/run.ts";
import { agySandboxPlan, bwrapArgs } from "../src/sandbox.ts";
import { ensureState, readRecord, saveRecord } from "../src/state.ts";
import { cli, initGitRepo, sandbox, until } from "./helpers.ts";
import { hubOnce, projectBox, settle } from "./project-helpers.ts";
import { inSandbox } from "./requirements.ts";

function writeEnv(
  box: ReturnType<typeof sandbox>,
  check: "normal" | "fail" | "unknown" = "normal",
): NodeJS.ProcessEnv {
  if (process.platform !== "darwin") return box.env;
  const auth = join(box.root, ".gemini", "antigravity-cli");
  mkdirSync(auth, { recursive: true });
  writeFileSync(join(auth, "antigravity-oauth-token-unified"), "fake");
  // The fake CLI's log must also stay in the worktree.
  const env: NodeJS.ProcessEnv = { ...box.env, FAKE_LOG: "worker.log" };
  if (inSandbox(process.env) || check !== "normal") {
    // Seatbelt cannot be nested. Stand in only for the wrapper of this box's fake agy.
    const mock = join(box.root, "fake-seatbelt.mjs");
    writeFileSync(
      mock,
      `import cp from "node:child_process";
       import { syncBuiltinESMExports } from "node:module";
       const sync = cp.spawnSync;
       cp.spawnSync = (command, args, options) => {
         if (command === "/usr/bin/sandbox-exec" && args[2] === process.execPath) {
           if (${check === "unknown"}) return {status: 0, stdout: ""};
           if (${check === "fail"}) return {status: 2, stdout: ""};
           return {status: 0, stdout: "confined\\n"};
         }
         return sync(command, args, options);
       };
       const spawn = cp.spawn;
       cp.spawn = (command, args, options) => {
         if (${inSandbox(process.env)} && command === "/usr/bin/sandbox-exec" && args[0] === "-p" && args[2] === "agy") {
           return spawn(${JSON.stringify(join(box.root, "bin", "agy"))}, args.slice(3), options);
         }
         return spawn(command, args, options);
       };
       syncBuiltinESMExports();`,
    );
    env.NODE_OPTIONS = [env.NODE_OPTIONS, "--import=" + mock].filter(Boolean).join(" ");
  }
  return env;
}

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "casm-test",
  GIT_AUTHOR_EMAIL: "casm-test@example.invalid",
  GIT_COMMITTER_NAME: "casm-test",
  GIT_COMMITTER_EMAIL: "casm-test@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

const mkResult = (fields: Record<string, unknown>) =>
  [
    JSON.stringify({ event: "init", conversation_id: "agy-1" }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "agy-1",
        step_type: "agent_response",
        text_delta: "@agent-board",
      },
    }),
    JSON.stringify({ event: "result", result: { conversation_id: "agy-1", ...fields } }),
  ].join("\n");

const ALL_ANTIGRAVITY_ENV = {
  ANTIGRAVITY_AGENT: "1",
  ANTIGRAVITY_AGENTAPI_EXE: "/opt/agy/agentapi",
  ANTIGRAVITY_APP_DATA_DIR: "/home/user/.gemini/antigravity-cli",
  ANTIGRAVITY_CONVERSATION_ID: "conv-parent",
  ANTIGRAVITY_CSRF_TOKEN: "csrf-secret",
  ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1234",
  ANTIGRAVITY_LS_VERSION: "1.5.21",
  ANTIGRAVITY_PROJECT_ID: "proj-1",
  ANTIGRAVITY_SOURCE_METADATA: "meta",
  ANTIGRAVITY_TRAJECTORY_ID: "traj-1",
};

test("agy argv covers 11 read-only deny rules, 3 write allow rules, flags, and instructions", () => {
  assert.equal(AGY_READONLY_DENY_RULES.length, 11);
  assert.deepEqual(AGY_WRITE_ALLOW_RULES, ["command(*)", "unsandboxed(*)", "write_file(*)"]);

  const roArgs = agy.argv({
    prompt: "-help",
    write: false,
    nativeId: null,
    model: null,
    instructions: "worker role",
  });
  assert.equal(roArgs[0], "--output-format");
  assert.equal(roArgs[1], "stream-json");
  assert(roArgs.includes("--disable-slash-commands"));
  const roSettings = JSON.parse(roArgs[roArgs.indexOf("--settings") + 1]!) as {
    permissions: { deny: string[]; allow?: string[] };
  };
  assert.deepEqual(roSettings, {
    permissions: { allow: [...AGY_READONLY_ALLOW_RULES], deny: [...AGY_READONLY_DENY_RULES] },
  });
  assert.deepEqual(AGY_READONLY_ALLOW_RULES, ["read_file(*)"]);
  assert.equal(roArgs.at(-1), "-p=worker role\n\n-help");
  assert(!roArgs.some((arg) => /--dangerously-/.test(arg)));

  const wrArgs = agy.argv({
    prompt: "next turn",
    write: true,
    nativeId: "a-1",
    model: "gemini-4-carbon-low",
    effort: "high",
    instructions: "worker role",
  });
  const wrSettings = JSON.parse(wrArgs[wrArgs.indexOf("--settings") + 1]!) as {
    permissions: { allow: string[]; deny?: string[] };
  };
  assert.deepEqual(wrSettings, { permissions: { allow: [...AGY_WRITE_ALLOW_RULES] } });
  assert.equal(wrArgs[wrArgs.indexOf("--conversation") + 1], "a-1");
  assert.equal(wrArgs[wrArgs.indexOf("--model") + 1], "gemini-4-carbon-low");
  assert.equal(wrArgs[wrArgs.indexOf("--effort") + 1], "high");
  assert.equal(wrArgs.at(-1), "-p=next turn");
  assert(!wrArgs.some((arg) => /--dangerously-/.test(arg)));
});

test("agy parse fails on denied_actions regardless of response, validates IDs, and keeps texts on result only", () => {
  // Non-empty response + non-empty denied_actions -> failed (not done)
  const nonEmptyDenied = agy.parse(
    mkResult({ status: "SUCCESS", response: "説明のみ", denied_actions: ["write_file"] }),
    0,
  );
  assert.equal(nonEmptyDenied.status, "failed");
  assert.equal(nonEmptyDenied.result, "説明のみ");
  assert.match(nonEmptyDenied.reason!, /denied actions: write_file/);

  // Empty response + non-empty denied_actions -> failed
  const emptyDenied = agy.parse(
    mkResult({
      status: "SUCCESS",
      response: "",
      denied_actions: [{ action: "command", display_name: "Bash" }],
    }),
    0,
  );
  assert.equal(emptyDenied.status, "failed");
  assert.equal(emptyDenied.result, null);
  assert.match(emptyDenied.reason!, /command/);

  // Missing result event (e.g. terminated mid-turn) keeps nativeId from init
  const noResult = agy.parse(JSON.stringify({ event: "init", conversation_id: "agy-partial" }), 0);
  assert.equal(noResult.status, "failed");
  assert.equal(noResult.nativeId, "agy-partial");
  assert.match(noResult.reason!, /no result event/);

  // Error status and non-zero exit
  const errStatus = agy.parse(
    mkResult({ status: "ERROR", response: "", error: "conversation missing" }),
    1,
  );
  assert.equal(errStatus.status, "failed");
  assert.equal(errStatus.reason, "conversation missing");

  // Invalid conversation_id is rejected by validId()
  const badIdOutput = [
    JSON.stringify({ event: "init", conversation_id: "../bad" }),
    JSON.stringify({
      event: "result",
      result: { conversation_id: "../bad", status: "SUCCESS", response: "ok" },
    }),
  ].join("\n");
  const rejected = agy.parse(badIdOutput, 0);
  assert.equal(rejected.status, "failed");
  assert.equal(rejected.nativeId, null);
  assert.match(rejected.reason!, /conversation_id missing or invalid/);
  assert.equal(
    agy.events(JSON.stringify({ event: "init", conversation_id: "../bad" })).nativeId,
    null,
  );

  // knownNativeId fallback on resume
  const resumedNoId = agy.parse(
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "resumed ok" } }),
    0,
    "known-1",
  );
  assert.deepEqual(resumedNoId, {
    nativeId: "known-1",
    result: "resumed ok",
    status: "done",
    reason: null,
  });
  assert.equal(alwaysTainted("agy"), false);
});

// Shapes seen in agy 1.5.25 stream-json (read-only settings, 2026-12-06).
const step = (tool: string, parameters: object) =>
  JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "c-1",
      state: "ACTIVE",
      step_type: "tool",
      tool_name: tool,
      tool_info: { name: tool, parameters },
    },
  });
test("agy taints only on tools that reach outside, a network command, or an unknown tool", () => {
  const judge = (line: string) => taints(agy.events(line));
  assert.equal(judge(step("view_file", { AbsolutePath: "/r/a.ts" })), false);
  assert.equal(judge(step("read_file", { Path: "/r/a.ts", StartLine: 1 })), false);
  assert.equal(judge(step("grep_search", { Query: "x" })), false);
  assert.equal(judge(step("run_command", { CommandLine: "ls -la /r" })), false);
  assert.equal(judge(step("search_web", { query: "node 24 lts" })), true);
  assert.equal(judge(step("read_url_content", { Url: "https://example.com" })), true);
  assert.equal(judge(step("run_command", { CommandLine: "curl -fsSL https://example.com" })), true);
  assert.equal(judge(step("open_browser_url", { Url: "https://example.com" })), true);
  assert.equal(judge(step("some_new_tool", {})), true);
  // init lists every tool agy has, including web ones; listing is not using.
  const init = JSON.stringify({
    event: "init",
    init: { conversation_id: "c-1", tools: ["search_web", "read_url_content", "view_file"] },
  });
  assert.equal(judge(init), false);
});

test("agyEnv strips secrets, all ANTIGRAVITY_* keys, and secret-named CASM_* while keeping control keys", () => {
  const cleaned = agyEnv({
    PATH: "/usr/bin",
    FAKE_NORMAL_VAR: "keep-me",
    GITHUB_TOKEN: "ghp_secret",
    SSH_AUTH_SOCK: "/tmp/ssh",
    CASM_API_TOKEN: "drop-casm-token",
    CASM_SECRET: "drop-casm-secret",
    CASM_SELF: "agy:casm-1",
    CASM_PARENT: "claude:root",
    CASM_DEPTH: "1",
    CASM_MAX_DEPTH: "2",
    CASM_BOARD: "b1",
    CASM_BOARD_ACCESS: "write",
    ...ALL_ANTIGRAVITY_ENV,
  });
  assert.deepEqual(cleaned, {
    PATH: "/usr/bin",
    FAKE_NORMAL_VAR: "keep-me",
    CASM_SELF: "agy:casm-1",
    CASM_PARENT: "claude:root",
    CASM_DEPTH: "1",
    CASM_MAX_DEPTH: "2",
    CASM_BOARD: "b1",
    CASM_BOARD_ACCESS: "write",
  });
});

test(
  "agy worker strips ANTIGRAVITY_* and secrets in read-only and write runs",
  { timeout: 10000 },
  async () => {
    const box = sandbox({
      ...GIT_IDENTITY,
      FAKE_VERSION: process.platform === "darwin" ? "1.5.32" : "1.5.21",
      FAKE_NATIVE_ID: "agy-env-1",
      FAKE_API_TOKEN: "top-secret",
      CASM_API_TOKEN: "casm-secret-tok",
      PEDUM_API_TOKEN: "fake-new",
      CASM_SECRET: "casm-secret-val",
      FAKE_NORMAL_VAR: "visible-var",
      ...ALL_ANTIGRAVITY_ENV,
    });
    try {
      const repo = join(box.root, "repo");
      mkdirSync(repo);
      initGitRepo(repo, box.env);

      // 1. Read-only run
      const roRun = await cli(box.env, [
        "spawn",
        "agy",
        "--read-only",
        "--cwd",
        repo,
        "--",
        "-dash",
      ]);
      assert.equal(roRun.code, 0, roRun.stderr);
      const roOut = JSON.parse(roRun.stdout) as ReturnType<typeof sessionOutput>;
      assert.equal(roOut.status, "done");
      assert.equal(roOut.handle, "agy:agy-env-1");

      // 2. Write (default worktree) run on both verified platforms.
      const wrRun = await cli({ ...writeEnv(box), FAKE_WRITE: "out.txt" }, [
        "spawn",
        "agy",
        "--cwd",
        repo,
        "--",
        "write task",
      ]);
      const logs = box.logs();
      if (process.platform === "linux" || process.platform === "darwin") {
        assert.equal(wrRun.code, 0, wrRun.stderr);
        const wrOut = JSON.parse(wrRun.stdout) as ReturnType<typeof sessionOutput>;
        assert.equal(wrOut.status, "done");
        assert.equal(wrOut.worktree?.commits, 1);
        if (process.platform === "darwin") {
          logs.push(JSON.parse(readFileSync(join(wrOut.cwd, "worker.log"), "utf8")));
        }
        assert.equal(logs.length, 2);
        assert.deepEqual(box.versionLogs(), []);
      } else {
        assert.equal(wrRun.code, 5, wrRun.stderr);
        assert.match(wrRun.stderr, /--read-only/);
        assert.equal(box.logs().length, 1);
      }

      // All executed worker runs received zero secrets and zero ANTIGRAVITY_* keys
      for (const entry of logs) {
        assert.equal(entry.secret, undefined);
        assert.equal(entry.casmApiToken, undefined);
        assert.equal(entry.pedum.apiToken, undefined);
        assert.equal(entry.pedum.self, entry.self);
        assert.equal(entry.casmSecret, undefined);
        assert.deepEqual(entry.antigravityKeys, []);
        assert.equal(entry.normalVar, "visible-var");
        assert.equal(entry.self.startsWith("agy:casm-"), true);
      }
    } finally {
      box.cleanup();
    }
  },
);

test("agy project thread writes to its own worktree on macOS", async (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const box = projectBox({
    ...GIT_IDENTITY,
    FAKE_VERSION: "1.5.32",
    FAKE_WRITE: "draft.md",
    FAKE_AGY_RESPONSE: "ok",
  });
  t.after(box.cleanup);
  box.setResult("ok");
  const thread = await newThread(box.dir, writeEnv(box), {
    project: "demo",
    agent: "agy",
    origin: "human",
    brief: "write a draft",
    mode: "worktree",
  });
  await settle(box.dir);
  const record = readRecord(box.dir, thread.casmId);
  assert.equal(record.status, "done", record.reason ?? "");
  assert.equal(record.cwd, join(box.dir, "worktrees", thread.casmId));
  assert.equal(record.worktree?.commits, 1);
  assert.equal(readFileSync(join(record.cwd, "draft.md"), "utf8"), "ok\n");
  assert(!existsSync(join(box.repo, "draft.md")));
});

test(
  "agySandboxPlan and Linux bwrap ordering isolate home, mount agy-state, overlay OAuth ro-bind, and share state across resume",
  { timeout: 10000 },
  async (t) => {
    if (process.platform !== "linux") return t.skip("bwrap is Linux only");
    const box = sandbox({
      ...GIT_IDENTITY,
      FAKE_VERSION: "1.5.21",
      FAKE_NATIVE_ID: "agy-bw-1",
      FAKE_WRITE: "edited.txt",
    });
    try {
      ensureState(box.dir);
      mkdirSync(join(box.root, ".ssh"), { recursive: true });
      writeFileSync(join(box.root, ".ssh", "config"), "Host secret\n");
      mkdirSync(join(box.root, ".agents"), { recursive: true });
      const hostAgyDir = join(box.root, ".gemini", "antigravity-cli");
      mkdirSync(hostAgyDir, { recursive: true });
      writeFileSync(join(hostAgyDir, "antigravity-oauth-token"), "oauth-tok\n");
      writeFileSync(join(hostAgyDir, "history.jsonl"), "secret-history\n");

      const repo = join(box.root, "repo");
      mkdirSync(repo);
      initGitRepo(repo, box.env);

      // Pure bwrapArgs mount ordering check on read-only worker reading another worktree
      const peerWt = join(box.dir, "worktrees", "peer-1");
      mkdirSync(peerWt, { recursive: true });
      const probeState = prepareAgyStateDir(box.dir, "casm-probe");
      assert.equal(statSync(probeState).mode & 0o777, 0o700);
      const roPlan = agySandboxPlan(box.root, box.dir, probeState, peerWt, false, box.env);
      const roBwrap = bwrapArgs(roPlan, ["-p=inspect"], "agy");
      const tmpGeminiIdx = roBwrap.indexOf(join(box.root, ".gemini"));
      const bindStateIdx = roBwrap.indexOf(probeState);
      const roTokenIdx = roBwrap.indexOf(join(hostAgyDir, "antigravity-oauth-token"));
      assert(tmpGeminiIdx > 0 && roBwrap[tmpGeminiIdx - 1] === "--tmpfs");
      assert(roBwrap.includes(join(box.root, ".agents")));
      assert(roBwrap.includes(peerWt));
      assert.equal(roBwrap[roBwrap.indexOf(peerWt) - 1], "--ro-bind");
      assert(bindStateIdx > tmpGeminiIdx && roBwrap[bindStateIdx - 1] === "--bind");
      assert(roTokenIdx > bindStateIdx && roBwrap[roTokenIdx - 1] === "--ro-bind");

      // Safe /tmp/... read-only cwd exposure & unsafe-overlap rejections
      const tmpRepoPlan = agySandboxPlan(box.root, box.dir, probeState, repo, false, box.env);
      const tmpRepoBwrap = bwrapArgs(tmpRepoPlan, ["-p=inspect"], "agy");
      const tmpRootIdx = tmpRepoBwrap.indexOf("/tmp");
      const repoBindIdx = tmpRepoBwrap.indexOf(repo);
      assert.deepEqual(tmpRepoPlan.exposedReadOnly, [repo]);
      assert(tmpRootIdx > 0 && tmpRepoBwrap[tmpRootIdx - 1] === "--tmpfs");
      assert(repoBindIdx > tmpRootIdx && tmpRepoBwrap[repoBindIdx - 1] === "--ro-bind");
      for (const unsafeCwd of ["/tmp", box.root, box.dir, join(box.root, ".ssh")]) {
        assert.deepEqual(
          agySandboxPlan(box.root, box.dir, probeState, unsafeCwd, false, box.env).exposedReadOnly,
          [],
        );
      }

      // End-to-end spawn + resume through fake bwrap
      const spawned = await start(
        { agent: "agy", mode: "worktree", cwd: repo, prompt: "first" },
        box.env,
        box.dir,
      );
      assert.equal(spawned.status, "done", spawned.reason ?? "");
      assert.equal(spawned.worktree?.commits, 1);

      const stateDir = join(box.dir, "agy-state", spawned.casmId);
      assert.equal(existsSync(stateDir), true);
      assert.equal(statSync(stateDir).mode & 0o777, 0o700);
      assert.equal(readFileSync(join(hostAgyDir, "history.jsonl"), "utf8"), "secret-history\n");

      const bwSpawn = box.bwrapLogs()[0]!;
      assert(bwSpawn.includes(spawned.worktree!.path));
      assert(bwSpawn.includes(stateDir));
      assert(bwSpawn.indexOf(join(box.root, ".gemini")) < bwSpawn.indexOf(stateDir));
      assert(
        bwSpawn.indexOf(stateDir) < bwSpawn.indexOf(join(hostAgyDir, "antigravity-oauth-token")),
      );

      // Resume shares exact same agy-state/<casmId> and appends 2nd failed turn preserving worktree
      const resFail = await cli(
        { ...box.env, FAKE_AGY_STATUS: "ERROR", FAKE_AGY_ERROR: "tool crash", FAKE_AGY_EXIT: "1" },
        ["resume", `agy:${spawned.nativeId}`, "--", "second"],
      );
      assert.equal(resFail.code, 1);
      const bwResume = box.bwrapLogs()[1]!;
      assert(bwResume.includes(stateDir));
      const updated = readRecord(box.dir, spawned.casmId);
      assert.equal(updated.status, "failed");
      assert.equal(updated.nativeId, "agy-bw-1");
      assert.equal(updated.turns.length, 2);
      assert.equal(updated.turns[1]!.status, "failed");
      assert.equal(existsSync(join(spawned.worktree!.path, "edited.txt")), true);
    } finally {
      box.cleanup();
    }
  },
);

test(
  "agy --board none saves nativeId immediately upon init without firing agent-board relay",
  { timeout: 10000 },
  async () => {
    const box = sandbox({
      AGENT_BOARD: "b1",
      FAKE_NATIVE_ID: "agy-init-save",
    });
    try {
      const repo = join(box.root, "repo");
      mkdirSync(repo);
      initGitRepo(repo, box.env);

      // 1. Response contains @agent-board line under --board none -> nativeId saved, boardLogs empty
      const noRelay = await start(
        {
          agent: "agy",
          mode: "read-only",
          cwd: repo,
          board: "none",
          prompt: '@agent-board {"kind":"finding","body":"should not relay"}',
        },
        box.env,
        box.dir,
      );
      assert.equal(noRelay.status, "done");
      assert.equal(noRelay.nativeId, "agy-init-save");
      assert.equal(box.boardLogs().length, 0);

      // 2. Hang after init under --board none -> nativeId is persisted BEFORE process exits, cancel marks failed
      const hangRec = await start(
        {
          agent: "agy",
          mode: "read-only",
          cwd: repo,
          board: "none",
          prompt: "hang",
          background: true,
        },
        { ...box.env, FAKE_AGY_HANG_AFTER_INIT: "1", FAKE_NATIVE_ID: "agy-live-id" },
        box.dir,
      );
      await until(() => readRecord(box.dir, hangRec.casmId).nativeId === "agy-live-id", 4000);
      const running = readRecord(box.dir, hangRec.casmId);
      assert.equal(running.status, "running");
      assert.equal(running.nativeId, "agy-live-id");

      const cancelled = await cancel(hangRec.aliases[0]!, box.env, box.dir);
      assert.equal(cancelled.status, "failed");
      assert.equal(cancelled.nativeId, "agy-live-id");
      assert.equal(cancelled.turns.length, 1);
      assert.equal(cancelled.turns[0]!.status, "failed");
      assert.equal(box.boardLogs().length, 0);
    } finally {
      box.cleanup();
    }
  },
);

test(
  "agy newer than the checked release can write on macOS and Linux",
  { timeout: 10000 },
  async () => {
    const box = sandbox({ ...GIT_IDENTITY, FAKE_VERSION: "1.5.99", FAKE_NATIVE_ID: "agy-v1" });
    try {
      const repo = join(box.root, "repo");
      mkdirSync(repo);
      initGitRepo(repo, box.env);

      const newer = await cli({ ...writeEnv(box), FAKE_LOG: "" }, [
        "spawn", "agy", "--cwd", repo, "--", "edit",
      ]);
      if (process.platform === "darwin") {
        assert.equal(newer.code, 0, newer.stderr);
        const output = JSON.parse(newer.stdout);
        assert.equal(output.mode, "worktree");
        assert.ok(output.worktree);
        assert.deepEqual(box.versionLogs(), []);
      } else if (process.platform === "linux")
        assert.equal(newer.code, 0, newer.stderr);
      else assert.equal(newer.code, 5);

      const sent = await cli(box.env, ["send", "agy:abc", "--", "hi"]);
      assert.notEqual(sent.code, 0);
    } finally {
      box.cleanup();
    }
  },
);

for (const scenario of ["in-place", "failed-check", "unknown", "resume-failed-check"] as const) {
  test(`macOS agy falls back to read-only on ${scenario}`, async (t) => {
    if (process.platform !== "darwin") return t.skip("macOS only");
    const box = sandbox({ ...GIT_IDENTITY, FAKE_VERSION: "1.5.32", FAKE_AGY_RESPONSE: "ok" });
    t.after(box.cleanup);
    const repo = join(box.root, "repo");
    mkdirSync(repo);
    initGitRepo(repo, box.env);
    const check = scenario === "failed-check" ? "fail" : scenario === "unknown" ? "unknown" : "normal";
    const env = writeEnv(box, check);
    const casmId = "11111111-2222-3333-4444-555555555555";
    const log = join(box.dir, "agy-state", casmId, "calls");
    env.FAKE_LOG = log;
    let record = await start(
      {
        agent: "agy",
        casmId,
        mode: scenario === "in-place" ? "in-place" : "worktree",
        cwd: repo,
        prompt: "edit",
      },
      env,
      ensureState(box.dir),
    );
    if (scenario === "resume-failed-check") {
      assert.equal(record.mode, "worktree");
      assert.equal(record.status, "done", record.reason ?? "");
      writeFileSync(join(record.cwd, "pending"), "do not commit");
      const next = { ...writeEnv(box, "fail"), FAKE_LOG: log };
      record = await resume(record.aliases[0]!, "continue", 30, next, box.dir);
      assert.equal(record.worktree?.commits, 0);
    } else if (scenario === "in-place") {
      assert.equal(record.worktree, null);
      assert.equal(record.cwd, repo);
    }
    assert.equal(record.status, "done", record.reason ?? "");
    assert.equal(record.mode, "read-only");
    assert.equal(record.write, false);
    assert.match(record.reason!, /読み取り専用/);
    const { args } = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!);
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
    assert.deepEqual(settings.permissions.deny, AGY_READONLY_DENY_RULES);
    assert.deepEqual(settings.permissions.allow, AGY_READONLY_ALLOW_RULES);
    assert.doesNotMatch(args.at(-1), /BypassSandbox: true/);
  });
}

test("macOS agy runs git, node and pnpm in its worktree after preflight", async (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const box = sandbox({ ...GIT_IDENTITY, FAKE_AGY_RESPONSE: "ok" });
  t.after(box.cleanup);
  const repo = join(box.root, "repo");
  mkdirSync(repo);
  initGitRepo(repo, box.env);
  // Only the agent is a fixture. Run the real tools with the worker's HOME and
  // PATH, without installing packages or using a registry or a remote repository.
  const env = writeEnv(box);
  env.PATH = [box.env.PATH, process.env.PATH].join(":");
  env.npm_config_offline = "true";
  const agent = join(box.root, "bin", "agy.ts");
  env.FAKE_DRIVER = join(box.root, "bin", "agy-driver.ts");
  copyFileSync(agent, env.FAKE_DRIVER);
  const outside = join(repo, "outside");
  writeFileSync(outside, "unchanged");
  if (!inSandbox(process.env)) env.FAKE_OUTSIDE = outside;
  writeFileSync(
    agent,
    `#!/bin/zsh -ef
git --no-optional-locks status --porcelain >&2
git archive --output=git.tar HEAD
echo '{"private":true,"scripts":{"proof":"node mark.cjs pnpm"}}' > package.json
cat > mark.cjs <<'JS_MARK'
const fs = require("node:fs");
if (process.env.FAKE_OUTSIDE) {
  require("node:assert/strict").throws(
    () => fs.closeSync(fs.openSync(process.env.FAKE_OUTSIDE, fs.constants.O_WRONLY)),
    err => err.code === "EPERM" || err.code === "EACCES"
  );
}
fs.writeFileSync(process.argv[2] + ".ok", "ok");
JS_MARK
node mark.cjs node
pnpm run proof >&2
exec node "$FAKE_DRIVER" "$@"
`,
  );
  const record = await start(
    { agent: "agy", mode: "worktree", cwd: repo, prompt: "exercise CLIs" },
    env,
    ensureState(box.dir),
  );
  assert.equal(record.status, "done", record.reason ?? "");
  assert.equal(record.mode, "worktree");
  assert.equal(record.worktree?.commits, 1);
  assert.equal(readFileSync(outside, "utf8"), "unchanged");
  for (const name of ["git.tar", "node.ok", "pnpm.ok"]) {
    assert(statSync(join(record.cwd, name)).size > 0);
    assert(!existsSync(join(repo, name)));
  }
});

test("macOS agy keeps an undelivered commit through a read-only resume and hub sweep", async (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const box = projectBox({ ...GIT_IDENTITY, FAKE_AGY_RESPONSE: "draft" });
  t.after(box.cleanup);
  box.setResult("ok");
  const thread = await newThread(box.dir, { ...writeEnv(box), FAKE_WRITE: "draft.md" }, {
    project: "demo",
    agent: "agy",
    origin: "human",
    brief: "write a draft",
    mode: "worktree",
  });
  await settle(box.dir);
  const first = readRecord(box.dir, thread.casmId);
  assert.equal(first.worktree?.commits, 1);
  const env = writeEnv(box, "fail");
  env.FAKE_LOG = "";
  env.FAKE_AGY_RESPONSE = '@casm {"kind":"state","state":"review_ready"}';
  const result = await resume(first.aliases[0]!, "report", 30, env, box.dir);
  assert.equal(result.status, "done", result.reason ?? "");
  assert.equal(result.write, false);
  assert.equal(result.agyReadOnlyFallback, true);
  assert.equal(result.mode, "worktree");
  await settle(box.dir);
  await sweep(box.dir, box.env, "demo", hubOnce);
  const view = threadView(box.dir, "demo", thread.thread);
  assert.equal(view.state, "review_ready");
  assert.equal(view.branch, first.worktree!.branch);
  assert.equal(view.delivery?.stage, "review");
  assert(!readEvents(box.dir, "demo").some(e => e.thread === thread.thread && e.kind === "thread.closed"));
  assert.equal(readRecord(box.dir, thread.casmId).worktree?.head, first.worktree!.head);
  assert.equal(readFileSync(join(first.cwd, "draft.md"), "utf8"), "draft\n");
});

for (const change of ["none", "commit", "untracked", "unavailable"] as const) {
  test(`legacy agy research checks Git before closing: ${change}`, async (t) => {
    if (process.platform !== "darwin") return t.skip("macOS only");
    const box = projectBox({
      ...GIT_IDENTITY,
      FAKE_AGY_RESPONSE:
        '@casm {"kind":"state","state":"review_ready","finding":"確認済みです。","evidence":"調査しました。","unchecked":"実機は未確認です。","next":"追加作業はありません。"}',
    });
    t.after(box.cleanup);
    box.setResult("ok");
    const request = append(box.dir, "demo", {
      kind: "thread.requested",
      origin: "agent",
      thread: "coord",
      agent: "agy",
      brief: "調査",
      workKind: "research",
    });
    const env = writeEnv(box);
    env.FAKE_LOG = "";
    if (change === "commit") env.FAKE_WRITE = "draft.md";
    const { thread, casmId } = await newThread(box.dir, env, {
      project: "demo",
      agent: "agy",
      origin: "human",
      mode: "worktree",
      brief: "調査",
      requestSeq: request.seq,
    });
    await settle(box.dir);
    const old = readRecord(box.dir, casmId);
    assert.equal(old.worktree?.commits, change === "commit" ? 1 : 0);
    if (change === "untracked") writeFileSync(join(old.cwd, "notes.md"), "pending");
    if (change === "unavailable") old.worktree!.repo = join(box.root, "missing");
    saveRecord(box.dir, { ...old, mode: "read-only", write: false, agyReadOnlyFallback: true });
    for (let i = 0; i < 2; i++) {
      await sweep(box.dir, box.env, "demo", hubOnce);
      await settle(box.dir);
    }
    const view = threadView(box.dir, "demo", thread);
    assert.equal(view.state, change === "none" ? "done" : "review_ready");
    const closed = readEvents(box.dir, "demo").filter(
      (event) => event.thread === thread && event.kind === "thread.closed",
    );
    assert.equal(closed.length, change === "none" ? 1 : 0);
    if (change === "none") assert.equal(closed[0]?.unchanged, true);
    if (change === "untracked" || change === "unavailable") assert.equal(view.unchanged?.dirty, true);
    assert.equal(readRecord(box.dir, casmId).mode, "read-only");
    const record = recordLookup(box.dir)(casmId)!;
    assert.equal(record.mode, "worktree");
    assert.equal(record.write, false);
    assert.equal(unchangedWorktree(record), change === "none");
  });
}
