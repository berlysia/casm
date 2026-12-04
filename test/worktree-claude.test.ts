import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claude } from "../src/adapters/claude.ts";
import { DEFAULT_INSTRUCTIONS } from "../src/profile.ts";
import { status } from "../src/run.ts";
import type { SessionOutput } from "../src/run.ts";
import { IDENTITY, cli, git, repo, sandbox, until } from "./helpers.ts";

const platform = process.platform === "darwin" ? "darwin" : "linux";
const CLAUDE_VERSION = claude.capabilities.writeConfined[platform].verifiedVersion!;

test(
  "codex workers get a CODEX_HOME of their own that shares only auth.json",
  { timeout: 10000 },
  async () => {
    const box = sandbox();
    try {
      mkdirSync(join(box.root, ".codex"));
      writeFileSync(join(box.root, ".codex", "AGENTS.md"), "user instructions\n");
      const config = join(box.root, "config", "casm");
      mkdirSync(config, { recursive: true });
      writeFileSync(join(config, "worker-instructions.md"), "custom worker role\n");
      const env = { ...box.env, XDG_CONFIG_HOME: join(box.root, "config") };
      const run = await cli(env, ["spawn", "codex", "--read-only", "--", "hi"]);
      assert.equal(run.code, 0, run.stderr);
      const home = join(box.dir, "codex-home");
      assert.equal(box.logs()[0]!.codexHome, home);
      assert(box.logs()[0]!.args.includes("--ignore-rules"));
      assert.equal(readFileSync(join(home, "AGENTS.md"), "utf8"), "custom worker role\n");
      assert.equal(readlinkSync(join(home, "auth.json")), join(box.root, ".codex", "auth.json"));
      assert.equal(lstatSync(home).mode & 0o077, 0);

      // A link replaced by a file is restored, and the turn reports it.
      rmSync(join(home, "auth.json"));
      writeFileSync(join(home, "auth.json"), "{}");
      const session = JSON.parse(
        (await cli(env, ["resume", "codex:native-test", "--", "again"])).stdout,
      ) as SessionOutput;
      assert.match(session.reason ?? "", /auth\.json/);
      assert(lstatSync(join(home, "auth.json")).isSymbolicLink());

      // claude workers keep the user's environment and get the role text as a system prompt.
      const second = await cli(box.env, ["spawn", "claude", "--read-only", "--", "hi"]);
      assert.equal(second.code, 0, second.stderr);
      const log = box.logs().at(-1)!;
      assert.equal(log.codexHome, undefined);
      assert.equal(log.args[log.args.indexOf("--append-system-prompt") + 1], DEFAULT_INSTRUCTIONS);
    } finally {
      box.cleanup();
    }
  },
);

test(
  "a claude worker writes in its worktree when its version is verified",
  { timeout: 10000 },
  async () => {
    const box = sandbox({ ...IDENTITY, FAKE_VERSION: CLAUDE_VERSION, FAKE_WRITE: "out.txt" });
    try {
      const caller = repo(box.root);
      const run = await cli(box.env, ["spawn", "claude", "--cwd", caller, "--", "done"]);
      assert.equal(run.code, 0, run.stderr);
      const session = JSON.parse(run.stdout) as SessionOutput;
      const args = box.logs()[0]!.args;
      assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob,Edit,Write,Bash");
      assert.equal(git(caller, "show", `${session.worktree!.branch}:out.txt`), "done");
    } finally {
      box.cleanup();
    }
  },
);

test(
  "cancel preserves partial worktree changes as a branch commit",
  { timeout: 10000 },
  async () => {
    const box = sandbox({
      ...IDENTITY,
      FAKE_VERSION: CLAUDE_VERSION,
      FAKE_WRITE: "partial.txt",
      FAKE_HANG_AFTER: "1",
      CASM_KILL_GRACE_MS: "50",
    });
    try {
      const caller = repo(box.root);
      const started = await cli(box.env, [
        "spawn",
        "claude",
        "--cwd",
        caller,
        "--background",
        "--",
        "wip",
      ]);
      assert.equal(started.code, 0, started.stderr);
      const initial = JSON.parse(started.stdout) as SessionOutput;
      await until(() => status(initial.handle, box.dir).lastOutputAt !== null, 3000);
      const cancelled = await cli(box.env, ["cancel", initial.handle]);
      assert.equal(cancelled.code, 0, cancelled.stderr);
      const out = JSON.parse(cancelled.stdout) as SessionOutput;
      assert.equal(out.status, "failed");
      assert.equal(out.reason, "cancelled");
      assert.equal(out.worktree?.commits, 1);
      assert.equal(git(caller, "show", `${out.worktree!.branch}:partial.txt`), "wip");
    } finally {
      box.cleanup();
    }
  },
);
