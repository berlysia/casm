import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { SessionRecord } from "../src/state.ts";
import { createWorktree, snapshot } from "../src/worktree.ts";
import { IDENTITY, git, repo } from "./helpers.ts";

// Real Git under $TMPDIR, never inside the repository under test, so no Git command here can
// reach the branch of the worktree that runs the tests.
function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "casm-worktree-head-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = repo(root);
  writeFileSync(join(main, "README"), "second\n");
  git(main, "commit", "--quiet", "-am", "second");
  const env = { ...process.env, ...IDENTITY };
  const tree = createWorktree(root, main, "0123456789abcdef", env);
  const record = { turns: [], project: null, worktree: tree } as unknown as SessionRecord;
  return { main, env, tree, record };
}

test("a merge committed and amended by the worker is recorded as the head", (t) => {
  const { main, env, tree, record } = setup(t);
  writeFileSync(join(tree.path, "work.txt"), "work\n");
  snapshot(record, env);
  assert.equal(tree.commits, 1);
  const recorded = tree.head;
  writeFileSync(join(main, "other.txt"), "other\n");
  git(main, "add", "other.txt");
  git(main, "commit", "--quiet", "-m", "advance");
  git(tree.path, "merge", "--quiet", "--no-ff", "--no-edit", git(main, "branch", "--show-current"));
  git(tree.path, "commit", "--quiet", "--amend", "-m", "統合の題を直す");
  const actual = git(tree.path, "rev-parse", "HEAD");
  assert.notEqual(actual, recorded);
  // Nothing is left to commit, so the turn's snapshot must still pick up the new tip.
  snapshot(record, env);
  assert.equal(tree.head, actual);
  assert.equal(tree.commits, 2);
  assert.equal(tree.error, null);
  assert.equal(git(tree.path, "rev-parse", "HEAD"), actual);
});

test("a rewritten branch is recorded and counted from the base", (t) => {
  const { env, tree, record } = setup(t);
  writeFileSync(join(tree.path, "a.txt"), "a\n");
  snapshot(record, env);
  writeFileSync(join(tree.path, "b.txt"), "b\n");
  snapshot(record, env);
  assert.equal(tree.commits, 2);
  const recorded = tree.head;
  git(tree.path, "reset", "--quiet", "--soft", tree.base);
  git(tree.path, "commit", "--quiet", "-m", "squashed");
  snapshot(record, env);
  assert.notEqual(tree.head, recorded);
  assert.equal(tree.head, git(tree.path, "rev-parse", "HEAD"));
  assert.equal(tree.commits, 1);
  assert.equal(tree.error, null);
});

test("dropping the base from the history is recorded as an error until restored", (t) => {
  const { env, tree, record } = setup(t);
  writeFileSync(join(tree.path, "a.txt"), "a\n");
  snapshot(record, env);
  const recorded = tree.head;
  git(tree.path, "reset", "--quiet", "--hard", tree.base + "~1");
  snapshot(record, env);
  assert.equal(tree.head, git(tree.path, "rev-parse", "HEAD"));
  assert.match(tree.error ?? "", /^head: base .* is no longer in the history/);
  git(tree.path, "reset", "--quiet", "--hard", recorded);
  snapshot(record, env);
  assert.equal(tree.head, recorded);
  assert.equal(tree.error, null);
});

test("a worktree off its branch is neither recorded nor committed", (t) => {
  const { env, tree, record } = setup(t);
  const recorded = tree.head;
  git(tree.path, "checkout", "--quiet", "--detach", tree.base + "~1");
  writeFileSync(join(tree.path, "stray.txt"), "stray\n");
  snapshot(record, env);
  assert.equal(tree.head, recorded);
  assert.equal(tree.commits, 0);
  assert.match(tree.error ?? "", /^head: worktree is not on casm\/01234567/);
  assert.equal(git(tree.path, "status", "--porcelain"), "?? stray.txt");
  git(tree.path, "checkout", "--quiet", tree.branch);
  snapshot(record, env);
  assert.equal(tree.error, null);
  assert.equal(tree.commits, 1);
  assert.equal(git(tree.path, "show", "--format=", "--name-only", "HEAD"), "stray.txt");
});

test("a failure from another step is not cleared by a clean head", (t) => {
  const { env, tree, record } = setup(t);
  tree.error = "git commit: earlier failure";
  snapshot(record, env);
  assert.equal(tree.error, "git commit: earlier failure");
});
