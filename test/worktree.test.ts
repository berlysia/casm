import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claude } from "../src/adapters/claude.ts";
import { codex } from "../src/adapters/codex.ts";
import { DEFAULT_INSTRUCTIONS } from "../src/profile.ts";
import { status } from "../src/run.ts";
import type { SessionOutput } from "../src/run.ts";
import { cli, sandbox, until } from "./helpers.ts";

const platform = process.platform === "darwin" ? "darwin" : "linux";
const CODEX_VERSION = codex.capabilities.writeConfined[platform].verifiedVersion!;
const CLAUDE_VERSION = claude.capabilities.writeConfined[platform].verifiedVersion!;
const IDENTITY = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};
function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...IDENTITY },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function repo(root: string): string {
  const path = join(root, "repo");
  mkdirSync(path);
  git(path, "init", "--quiet");
  writeFileSync(join(path, "README"), "base\n");
  git(path, "add", "README");
  git(path, "commit", "--quiet", "-m", "base");
  return path;
}

test(
  "a default (worktree) worker writes in its own worktree and branch; casm commits each turn",
  { timeout: 10000 },
  async () => {
    const box = sandbox({ ...IDENTITY, FAKE_VERSION: CODEX_VERSION, FAKE_WRITE: "out.txt" });
    try {
      const caller = repo(box.root);
      const base = git(caller, "rev-parse", "HEAD");
      const spawned = await cli(box.env, ["spawn", "codex", "--cwd", caller, "--", "first"]);
      assert.equal(spawned.code, 0, spawned.stderr);
      const session = JSON.parse(spawned.stdout) as SessionOutput;
      const tree = session.worktree!;
      assert.equal(session.mode, "worktree");
      assert.equal(tree.path, join(box.dir, "worktrees", session.aliases[0]!.slice(11)));
      assert.match(tree.branch, /^casm\/[0-9a-f]{8}$/);
      assert.equal(tree.base, base);
      assert.equal(tree.commits, 1);
      assert.equal(box.logs()[0]!.cwd, tree.path);
      // The caller's working tree is untouched; the change is on the worker's branch.
      assert.equal(existsSync(join(caller, "out.txt")), false);
      assert.equal(git(caller, "show", `${tree.branch}:out.txt`), "first");
      assert.equal(git(caller, "rev-parse", tree.branch), tree.head);

      const resumed = await cli(box.env, ["resume", session.handle, "--", "second"]);
      assert.equal(resumed.code, 0, resumed.stderr);
      const next = (JSON.parse(resumed.stdout) as SessionOutput).worktree!;
      assert.equal(box.logs()[1]!.cwd, tree.path);
      assert.equal(next.commits, 2);
      assert.equal(git(caller, "show", `${tree.branch}:out.txt`), "second");

      // A turn that changes nothing adds no commit.
      const quiet = await cli({ ...box.env, FAKE_WRITE: "" }, [
        "resume",
        session.handle,
        "--",
        "x",
      ]);
      assert.equal((JSON.parse(quiet.stdout) as SessionOutput).worktree!.commits, 2);

      // prune removes the worktree but keeps the branch; resume is then refused.
      const pruned = await cli(box.env, ["prune", "--days", "0"]);
      assert.equal(pruned.code, 0, pruned.stderr);
      assert.equal((JSON.parse(pruned.stdout) as { path: string }[])[0]!.path, tree.path);
      assert.equal(existsSync(tree.path), false);
      assert.equal(git(caller, "show", `${tree.branch}:out.txt`), "second");
      const refused = await cli(box.env, ["resume", session.handle, "--", "again"]);
      assert.equal(refused.code, 2);
      assert.match(refused.stderr, /pruned/);
      const again = await cli(box.env, ["prune", "--days", "0"]);
      assert.deepEqual(JSON.parse(again.stdout), []);
    } finally {
      box.cleanup();
    }
  },
);

test("parallel default workers get separate worktrees", { timeout: 10000 }, async () => {
  const box = sandbox({ ...IDENTITY, FAKE_VERSION: CODEX_VERSION, FAKE_WRITE: "out.txt" });
  try {
    const caller = repo(box.root);
    const runs = await Promise.all(
      ["a", "b"].map((prompt) => cli(box.env, ["spawn", "codex", "--cwd", caller, "--", prompt])),
    );
    const trees = runs.map((run) => (JSON.parse(run.stdout) as SessionOutput).worktree!);
    assert.notEqual(trees[0]!.path, trees[1]!.path);
    assert.notEqual(trees[0]!.branch, trees[1]!.branch);
    assert.deepEqual(
      trees.map((tree) => git(caller, "show", `${tree.branch}:out.txt`)).toSorted(),
      ["a", "b"],
    );
  } finally {
    box.cleanup();
  }
});

test(
  "a writing worker needs a git repository and a verified version",
  { timeout: 5000 },
  async () => {
    const box = sandbox({ ...IDENTITY, FAKE_VERSION: CODEX_VERSION });
    try {
      const plain = join(box.root, "plain");
      mkdirSync(plain);
      const outside = await cli(box.env, ["spawn", "codex", "--cwd", plain, "--", "hi"]);
      assert.equal(outside.code, 5);
      assert.match(outside.stderr, /--read-only/);
      const caller = repo(box.root);
      const mismatch = await cli({ ...box.env, FAKE_VERSION: "0.0.0" }, [
        "spawn",
        "codex",
        "--cwd",
        caller,
        "--",
        "hi",
      ]);
      assert.equal(mismatch.code, 5);
      assert.match(mismatch.stderr, /version mismatch.*--read-only/);
      assert.equal(existsSync(join(box.dir, "worktrees")), false);
      assert.equal(box.logs().length, 0);
      // --read-only runs in --cwd as is, with no worktree, even outside a repository.
      const read = await cli(box.env, [
        "spawn",
        "codex",
        "--read-only",
        "--cwd",
        plain,
        "--",
        "hi",
      ]);
      assert.equal(read.code, 0, read.stderr);
      const session = JSON.parse(read.stdout) as SessionOutput;
      assert.equal(session.mode, "read-only");
      assert.equal(session.worktree, null);
      assert.equal(box.logs()[0]!.cwd, plain);
      assert(box.logs()[0]!.args.includes("read-only"));
    } finally {
      box.cleanup();
    }
  },
);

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
