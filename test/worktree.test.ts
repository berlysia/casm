import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { codex } from "../src/adapters/codex.ts";
import type { SessionOutput } from "../src/run.ts";
import { IDENTITY, cli, git, repo, sandbox } from "./helpers.ts";

const platform = process.platform === "darwin" ? "darwin" : "linux";
const CODEX_VERSION = codex.capabilities.writeConfined[platform].verifiedVersion!;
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

test("a writing worker needs a git repository", { timeout: 5000 }, async () => {
  const box = sandbox({ ...IDENTITY, FAKE_VERSION: CODEX_VERSION });
  try {
    const plain = join(box.root, "plain");
    mkdirSync(plain);
    const outside = await cli(box.env, ["spawn", "codex", "--cwd", plain, "--", "hi"]);
    assert.equal(outside.code, 5);
    assert.match(outside.stderr, /--read-only/);
    assert.equal(existsSync(join(box.dir, "worktrees")), false);
    assert.equal(box.logs().length, 0);
    // --read-only runs in --cwd as is, with no worktree, even outside a repository.
    const read = await cli(box.env, ["spawn", "codex", "--read-only", "--cwd", plain, "--", "hi"]);
    assert.equal(read.code, 0, read.stderr);
    const session = JSON.parse(read.stdout) as SessionOutput;
    assert.equal(session.mode, "read-only");
    assert.equal(session.worktree, null);
    assert.equal(box.logs()[0]!.cwd, plain);
    assert(box.logs()[0]!.args.includes("read-only"));
  } finally {
    box.cleanup();
  }
});
