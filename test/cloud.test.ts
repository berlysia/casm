import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseCreation, isGithubRemote, cloudAppendix } from "../src/cloud.ts";
import { readRecord, listRecords } from "../src/state.ts";
import { initProject, readEvents } from "../src/project/store.ts";
import { cli, initGitRepo, sandbox, until } from "./helpers.ts";

const GIT_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "casm-test",
  GIT_AUTHOR_EMAIL: "casm-test@example.invalid",
  GIT_COMMITTER_NAME: "casm-test",
  GIT_COMMITTER_EMAIL: "casm-test@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
function git(cwd: string, args: string[]): string {
  const result = spawnSync("/usr/bin/git", ["-C", cwd, ...args], {
    env: { ...process.env, ...GIT_ENV },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

// A repo whose origin looks like GitHub, a bare "remote" that fetches really go to, and a pusher
// clone that plays the cloud session.
function cloudBox(extra: NodeJS.ProcessEnv = {}) {
  const box = sandbox({
    CASM_CLOUD_POLL_MS: "100",
    CASM_CLOUD_CREATE_MS: "3000",
    ...extra,
  });
  const scriptPath = join(box.bin, "script.ts");
  copyFileSync(fileURLToPath(new URL("./fake-script.ts", import.meta.url)), scriptPath);
  chmodSync(scriptPath, 0o700);
  symlinkSync(scriptPath, join(box.bin, "script"));
  const remote = join(box.root, "remote.git");
  git(box.root, ["init", "--quiet", "--bare", remote]);
  const repo = join(box.root, "repo");
  mkdirSync(repo);
  initGitRepo(repo, box.env);
  git(repo, ["remote", "add", "origin", "https://github.com/example/demo.git"]);
  git(repo, ["push", "--quiet", remote, "HEAD:refs/heads/main"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const pusher = join(box.root, "pusher");
  git(box.root, ["clone", "--quiet", remote, pusher]);
  box.env.CASM_CLOUD_FETCH_URL = remote;
  box.env.FAKE_SCRIPT_LOG = join(box.root, "script-log");
  // Many people harden git with safe.bareRepository=explicit; the per-worker bare repository must still work.
  box.env.GIT_CONFIG_COUNT = "1";
  box.env.GIT_CONFIG_KEY_0 = "safe.bareRepository";
  box.env.GIT_CONFIG_VALUE_0 = "explicit";
  // Pushes a commit on branch with the given files (null removes the file).
  const push = (branch: string, files: Record<string, string | null>): void => {
    const exists = git(pusher, ["ls-remote", "origin", `refs/heads/${branch}`]).trim() !== "";
    if (exists) {
      git(pusher, ["fetch", "--quiet", "origin", branch]);
      git(pusher, ["checkout", "--quiet", "-B", branch, "FETCH_HEAD"]);
    } else git(pusher, ["checkout", "--quiet", "-B", branch, "origin/main"]);
    for (const [path, content] of Object.entries(files)) {
      const full = join(pusher, path);
      if (content === null) git(pusher, ["rm", "--quiet", "-r", path]);
      else {
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, content);
        git(pusher, ["add", path]);
      }
    }
    git(pusher, ["commit", "--quiet", "--allow-empty", "-m", "cloud"]);
    git(pusher, ["push", "--quiet", "origin", `${branch}:refs/heads/${branch}`]);
  };
  const turnFile = (casmId: string, turn: number, body: object): Record<string, string> => ({
    [`.casm/${casmId}/turn-${turn}.json`]: JSON.stringify(body),
  });
  return { ...box, remote, repo, push, turnFile };
}
function out(stdout: string) {
  return JSON.parse(stdout.trim().split("\n").at(-1)!) as {
    handle: string;
    status: string;
    result: string | null;
    reason: string | null;
    mode: string;
    nativeId: string | null;
    turns: { status: string; reason: string | null }[];
    cloud: {
      branch: string | null;
      sessionUrl: string | null;
      startedFrom: string | null;
      turn: number;
      received: number;
      remote: string;
    } | null;
  };
}
async function spawnBackground(box: ReturnType<typeof cloudBox>, prompt = "do the thing") {
  const started = await cli(box.env, [
    "spawn",
    "claude-cloud",
    "--cwd",
    box.repo,
    "--background",
    "--timeout",
    "20",
    "--",
    prompt,
  ]);
  assert.equal(started.code, 0, started.stderr);
  const record = listRecords(box.dir)[0]!;
  return record.casmId;
}
async function waitFor(box: ReturnType<typeof cloudBox>, casmId: string) {
  await until(() => readRecord(box.dir, casmId).status !== "running", 20000);
  return readRecord(box.dir, casmId);
}

test("parseCreation reads the session id, url and the not-on-GitHub line", () => {
  const parsed = parseCreation(
    "\x1b[1mCreated cloud session: x\x1b[0m\r\nView: https://claude.ai/code/session_01AbC?from=cli&m=0\r\nBranch b is not on GitHub, so the cloud session starts from its own commit (1a2b).\r\n",
  );
  assert.equal(parsed.id, "session_01AbC");
  assert.equal(parsed.url, "https://claude.ai/code/session_01AbC");
  assert.match(parsed.startedFrom!, /^Branch b is not on GitHub/);
  assert.equal(parseCreation("nothing here").id, null);
  assert.ok(isGithubRemote("https://github.com/a/b.git"));
  assert.ok(isGithubRemote("git@github.com:a/b.git"));
  assert.ok(!isGithubRemote("https://gitlab.com/a/b.git"));
  assert.match(cloudAppendix("abc", 3), /\.casm\/abc\/turn-3\.json/);
});

test("claude-cloud spawn creates a session and ends the turn at its turn file", async () => {
  const box = cloudBox({ FAKE_CLOUD_SESSION: "session_01ABC" });
  try {
    const casmId = await spawnBackground(box);
    await until(() => readRecord(box.dir, casmId).nativeId === "session_01ABC", 10000);
    // The alias works before the turn ends (no board, no project).
    const early = await cli(box.env, ["status", "claude-cloud:session_01ABC"]);
    assert.equal(early.code, 0, early.stderr);
    assert.equal(out(early.stdout).status, "running");
    box.push("claude/x", box.turnFile(casmId, 1, { turn: 1, status: "done", result: "hi" }));
    const record = await waitFor(box, casmId);
    assert.equal(record.status, "done", record.reason ?? "");
    const shown = out((await cli(box.env, ["status", "claude-cloud:session_01ABC"])).stdout);
    assert.equal(shown.result, "hi");
    assert.equal(shown.mode, "cloud");
    assert.equal(shown.handle, "claude-cloud:session_01ABC");
    assert.equal(shown.cloud!.branch, "claude/x");
    assert.equal(shown.cloud!.sessionUrl, "https://claude.ai/code/session_01ABC");
    assert.equal(shown.cloud!.turn, 1);
    assert.equal(shown.cloud!.received, 1);
    // The prompt carried the turn-file instructions and was never parsed by the shell.
    const created = box.logs().find((log) => log.args.includes("--cloud"))!;
    assert.match(created.args[1]!, /^do the thing\n\n---\n\[casm\]/);
    assert.match(created.args[1]!, new RegExp(`\\.casm/${casmId}/turn-1\\.json`));
    const scriptArgs = JSON.parse(readFileSync(box.env.FAKE_SCRIPT_LOG!, "utf8").split("\n")[0]!);
    if (process.platform === "darwin") {
      // macOS script runs its argv directly, so the prompt is one argument and no shell parses it.
      assert.deepEqual(scriptArgs.slice(0, 2), ["-q", "/dev/null"]);
      assert.equal(scriptArgs[3], "--cloud");
      assert.match(scriptArgs[4], /^do the thing\n/);
    } else {
      assert.equal(scriptArgs[2], "-c");
      assert.ok(!scriptArgs[3].includes("do the thing"));
    }
  } finally {
    box.cleanup();
  }
});

test("claude-cloud resume sends one message and waits for the next turn on the same branch", async () => {
  const box = cloudBox({ FAKE_CLOUD_SESSION: "session_01RES" });
  try {
    const casmId = await spawnBackground(box);
    await until(() => readRecord(box.dir, casmId).nativeId !== null, 10000);
    box.push("claude/x", box.turnFile(casmId, 1, { turn: 1, status: "done", result: "one" }));
    await waitFor(box, casmId);
    // A turn-2 on another branch is not ours.
    box.push("claude/other", box.turnFile(casmId, 2, { turn: 2, status: "done", result: "wrong" }));
    const resumed = await cli(box.env, [
      "resume",
      "claude-cloud:session_01RES",
      "--background",
      "--",
      "next step",
    ]);
    assert.equal(resumed.code, 0, resumed.stderr + resumed.stdout);
    await until(() => readRecord(box.dir, casmId).cloud!.turn === 2, 10000);
    const sent = box.logs().find((log) => log.args.includes("-p"))!;
    assert.deepEqual(sent.args.slice(0, 5), [
      "-p",
      "--cloud",
      "session_01RES",
      "--output-format",
      "json",
    ]);
    assert.match(sent.args[5]!, /^next step\n\n---\n/);
    assert.match(sent.args[5]!, /turn-2\.json/);
    box.push("claude/x", box.turnFile(casmId, 2, { turn: 2, status: "done", result: "two" }));
    const record = await waitFor(box, casmId);
    assert.equal(record.status, "done", record.reason ?? "");
    assert.equal(record.result, "two");
    assert.equal(record.turns.length, 2);
  } finally {
    box.cleanup();
  }
});

test("claude-cloud resume fails the turn when the send is refused", async () => {
  const box = cloudBox({ FAKE_CLOUD_SESSION: "session_01NO" });
  try {
    const casmId = await spawnBackground(box);
    await until(() => readRecord(box.dir, casmId).nativeId !== null, 10000);
    box.push("claude/x", box.turnFile(casmId, 1, { turn: 1, status: "done", result: "one" }));
    await waitFor(box, casmId);
    const resumed = await cli({ ...box.env, FAKE_CLOUD_MODE: "send-fail" }, [
      "resume",
      "claude-cloud:session_01NO",
      "--",
      "next",
    ]);
    assert.equal(resumed.code, 1);
    const shown = out(resumed.stdout);
    assert.equal(shown.status, "failed");
    assert.match(shown.reason!, /cloud send failed: archived/);
    assert.equal(shown.cloud!.turn, 1);
  } finally {
    box.cleanup();
  }
});

test("claude-cloud creation failures: no id, untrusted cwd, non-GitHub origin", async () => {
  const box = cloudBox();
  try {
    const noid = await cli({ ...box.env, FAKE_CLOUD_MODE: "noid" }, [
      "spawn",
      "claude-cloud",
      "--cwd",
      box.repo,
      "--",
      "x",
    ]);
    assert.equal(noid.code, 1);
    assert.match(out(noid.stdout).reason!, /no cloud session id .*Something unexpected/);
    const trust = await cli(
      { ...box.env, FAKE_CLOUD_MODE: "trust", CASM_CLOUD_CREATE_MS: "3000" },
      ["spawn", "claude-cloud", "--cwd", box.repo, "--", "x"],
    );
    assert.equal(trust.code, 1);
    assert.match(out(trust.stdout).reason!, /claude does not trust/);
    git(box.repo, ["remote", "set-url", "origin", "https://gitlab.com/example/demo.git"]);
    const gitlab = await cli(box.env, ["spawn", "claude-cloud", "--cwd", box.repo, "--", "x"]);
    assert.equal(gitlab.code, 1);
    assert.match(out(gitlab.stdout).reason!, /origin is not a github\.com remote/);
  } finally {
    box.cleanup();
  }
});

test("claude-cloud timeout during creation has no session ID", async () => {
  const box = cloudBox({ FAKE_CLOUD_MODE: "slow", CASM_WORKER_TIMEOUT_MS: "500" });
  try {
    const timed = await cli(box.env, ["spawn", "claude-cloud", "--cwd", box.repo, "--", "slow work"]);
    assert.equal(timed.code, 1);
    const first = out(timed.stdout);
    assert.equal(first.nativeId, null);
    assert.match(first.reason!, /^timeout during creation; a cloud session may exist/);
  } finally {
    box.cleanup();
  }
});

test("claude-cloud timeout leaves the session running and --collect picks up the late file", async () => {
  const box = cloudBox({
    FAKE_CLOUD_SESSION: "session_01LATE",
    FAKE_CLOUD_MODE: "slow",
    CASM_CLOUD_CREATE_MS: "15000",
  });
  try {
    // Expire the worker's wait only once the real supervisor has saved the fake
    // session ID. Concurrent tests can delay the CLI beyond the old 2 s deadline.
    const clock = new URL("./cloud-timeout.ts", import.meta.url);
    const NODE_OPTIONS = [box.env.NODE_OPTIONS, "--import=" + clock.href].filter(Boolean).join(" ");
    const timed = await cli({ ...box.env, NODE_OPTIONS }, [
      "spawn",
      "claude-cloud",
      "--cwd",
      box.repo,
      "--timeout",
      "20",
      "--",
      "slow work",
    ]);
    assert.equal(timed.code, 1);
    const first = out(timed.stdout);
    assert.match(first.reason!, /^timeout; the cloud session may still be running/);
    assert.equal(first.nativeId, "session_01LATE");
    const casmId = listRecords(box.dir)[0]!.casmId;
    // Nothing is pending to collect for other agents or a read turn; here turn 1 is pending.
    box.push("claude/late", box.turnFile(casmId, 1, { turn: 1, status: "done", result: "late" }));
    const collected = await cli(box.env, ["resume", "claude-cloud:session_01LATE", "--collect"]);
    assert.equal(collected.code, 0, collected.stderr);
    const shown = out(collected.stdout);
    assert.equal(shown.status, "done");
    assert.equal(shown.result, "late");
    assert.equal(shown.cloud!.branch, "claude/late");
    const again = await cli(box.env, ["resume", "claude-cloud:session_01LATE", "--collect"]);
    assert.equal(again.code, 2);
    assert.match(again.stderr, /No cloud turn is pending/);
  } finally {
    box.cleanup();
  }
});

test("claude-cloud ignores files that are not this turn's", async () => {
  const box = cloudBox({ FAKE_CLOUD_SESSION: "session_01IGN" });
  try {
    // A branch that existed before creation is not ours, even with a matching file later.
    box.push("claude/old", {});
    const casmId = await spawnBackground(box);
    await until(() => readRecord(box.dir, casmId).nativeId !== null, 10000);
    box.push("claude/a", box.turnFile("other-id", 1, { turn: 1, status: "done", result: "x" }));
    box.push("claude/b", box.turnFile(casmId, 1, { turn: 2, status: "done", result: "x" }));
    box.push("claude/c", { [`.casm/${casmId}/turn-1.json`]: "{not json" });
    box.push("feature/x", box.turnFile(casmId, 1, { turn: 1, status: "done", result: "x" }));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(readRecord(box.dir, casmId).status, "running");
    // A file added and then removed in the same push still ends the turn.
    box.push("claude/d", box.turnFile(casmId, 1, { turn: 1, status: "done", result: "ok" }));
    box.push("claude/d", { ".casm": null });
    const record = await waitFor(box, casmId);
    assert.equal(record.status, "done", record.reason ?? "");
    assert.equal(record.cloud!.branch, "claude/d");
  } finally {
    box.cleanup();
  }
});

test("claude-cloud cancel stops only the wait, with the cloud wording", async () => {
  const box = cloudBox({ FAKE_CLOUD_SESSION: "session_01CAN", FAKE_CLOUD_MODE: "slow" });
  try {
    const casmId = await spawnBackground(box);
    const during = await cli(box.env, ["cancel", `claude-cloud:casm-${casmId}`]);
    assert.match(
      out(during.stdout).reason!,
      /^cancelled during creation; a cloud session may exist/,
    );
    const box2Id = await (async () => {
      box.env.FAKE_CLOUD_MODE = "create";
      return spawnBackground(box);
    })();
    const second = listRecords(box.dir).find((r) => r.casmId !== casmId)!.casmId;
    assert.ok(box2Id);
    await until(() => readRecord(box.dir, second).nativeId !== null, 10000);
    const cancelled = await cli(box.env, ["cancel", "claude-cloud:session_01CAN"]);
    assert.equal(out(cancelled.stdout).reason, "cancelled; the cloud session keeps running");
  } finally {
    box.cleanup();
  }
});

test("claude-cloud refuses local write modes, model, effort, board, device and long prompts", async () => {
  const box = cloudBox();
  try {
    for (const flags of [
      ["--read-only"],
      ["--in-place"],
      ["--write"],
      ["--model", "x"],
      ["--effort", "high"],
      ["--board", "rw"],
      ["--device", "d"],
    ]) {
      const result = await cli(box.env, [
        "spawn",
        "claude-cloud",
        ...flags,
        "--cwd",
        box.repo,
        "--",
        "x",
      ]);
      assert.equal(result.code, 2, `${flags.join(" ")}: ${result.stderr}`);
    }
    const long = await cli(box.env, [
      "spawn",
      "claude-cloud",
      "--cwd",
      box.repo,
      "--",
      "x".repeat(101 * 1024),
    ]);
    assert.equal(long.code, 2);
    assert.equal(listRecords(box.dir).length, 0);
  } finally {
    box.cleanup();
  }
});

test("claude-cloud leaves the caller's checkout as it was", async () => {
  const box = cloudBox({ FAKE_CLOUD_SESSION: "session_01CLEAN" });
  try {
    const head = git(box.repo, ["rev-parse", "HEAD"]);
    const statusBefore = git(box.repo, ["status", "--porcelain"]);
    const casmId = await spawnBackground(box, 'x"; touch pwned; "');
    await until(() => readRecord(box.dir, casmId).nativeId !== null, 10000);
    box.push("claude/x", box.turnFile(casmId, 1, { turn: 1, status: "done", result: "hi" }));
    await waitFor(box, casmId);
    assert.equal(git(box.repo, ["rev-parse", "HEAD"]), head);
    assert.equal(git(box.repo, ["status", "--porcelain"]), statusBefore);
    assert.equal(existsSync(join(box.repo, "pwned")), false);
    assert.equal(existsSync(join(box.root, "pwned")), false);
  } finally {
    box.cleanup();
  }
});

test("a claude-cloud project thread takes @casm lines from the turn file, tainted", async () => {
  const box = cloudBox({ FAKE_CLOUD_SESSION: "session_01PRJ", CASM_LOCK_SETTLE_MS: "0" });
  try {
    initProject(box.dir, { name: "demo", repo: box.repo, agents: ["claude-cloud"] });
    const created = await cli(box.env, ["thread", "new", "demo", "claude-cloud", "--", "work"]);
    assert.equal(created.code, 0, created.stderr);
    const casmId = readEvents(box.dir, "demo").find((e) => e.kind === "thread.created")!
      .casmId as string;
    await until(() => readRecord(box.dir, casmId).nativeId !== null, 10000);
    const sent = box.logs().find((log) => log.args.includes("--cloud"))!;
    assert.match(sent.args[1]!, /@casm/);
    box.push(
      "claude/p",
      box.turnFile(casmId, 1, {
        turn: 1,
        status: "done",
        result: `結果\n@casm ${JSON.stringify({ kind: "post", text: "途中経過" })}`,
      }),
    );
    const record = await waitFor(box, casmId);
    assert.equal(record.status, "done", record.reason ?? "");
    assert.equal(record.mode, "cloud");
    const events = readEvents(box.dir, "demo");
    const post = events.find((e) => e.kind === "post")!;
    assert.ok(post, JSON.stringify(events.map((e) => e.kind)));
    assert.equal(post.tainted, true);
    const finished = events.find((e) => e.kind === "turn.finished")!;
    assert.equal(finished.tainted, true);
  } finally {
    box.cleanup();
  }
});
