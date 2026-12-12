// Writing workers get a git worktree and branch of their own, so parallel workers and the caller
// never write the same files. The worker cannot commit (the worktree's git metadata lives in the
// caller's .git, outside the worker sandbox), so the supervisor snapshots each turn as a commit.
import { changeMessage } from "./project/change-message.ts";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { failure, recordPath, saveRecord } from "./state.ts";
import type { SessionRecord } from "./state.ts";

// cloud: claude-cloud workers write only on the cloud side (a branch the session pushes).
export type WorkerMode = "worktree" | "in-place" | "read-only" | "cloud";
export type Worktree = {
  repo: string;
  path: string;
  branch: string;
  base: string;
  head: string;
  commits: number;
  removed: boolean;
  cloudConflict?: string;
  error: string | null;
};
export function isMode(value: string): value is WorkerMode {
  return value === "worktree" || value === "in-place" || value === "read-only";
}

function git(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-C", cwd, ...args], { shell: false, env, encoding: "utf8" });
  return {
    status: result.status,
    stdout: result.stdout?.trim() ?? "",
    stderr: (result.stderr?.trim() || result.error?.message) ?? "",
  };
}

export function createWorktree(
  dir: string,
  cwd: string,
  casmId: string,
  env: NodeJS.ProcessEnv,
  startCommit = "HEAD",
): Worktree {
  const top = git(cwd, ["rev-parse", "--show-toplevel"], env);
  if (top.status !== 0)
    throw failure(5, `A writing worker needs a git repository (or --read-only): ${cwd}`);
  const head = git(top.stdout, ["rev-parse", "--verify", startCommit], env);
  if (head.status !== 0) throw failure(5, `The repository has no commit to branch from: ${cwd}`);
  const parent = join(dir, "worktrees");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  chmodSync(parent, 0o700);
  const path = join(parent, casmId);
  const branch = `casm/${casmId.slice(0, 8)}`;
  const added = git(
    top.stdout,
    ["worktree", "add", "--quiet", "-b", branch, path, head.stdout],
    env,
  );
  if (added.status !== 0) throw failure(5, `git worktree add failed: ${added.stderr.slice(-500)}`);
  return {
    repo: realpathSync(top.stdout),
    path: realpathSync(path),
    branch,
    base: head.stdout,
    head: head.stdout,
    commits: 0,
    removed: false,
    error: null,
  };
}

// Commits what the worker left in its worktree. A failure is recorded, never fatal to the turn.
export function snapshot(record: SessionRecord, env: NodeJS.ProcessEnv): void {
  const tree = record.worktree;
  if (tree === null || tree.removed) return;
  const fail = (step: string, result: { stderr: string }): void => {
    tree.error = `${step}: ${result.stderr.slice(-300)}`;
  };
  const merging = git(tree.path, ["rev-parse", "--verify", "MERGE_HEAD"], env).status === 0;
  if (merging && git(tree.path, ["diff", "--check"], env).stdout.includes("conflict marker"))
    return fail("merge", { stderr: "unresolved conflict markers" });
  const add = git(tree.path, ["add", "--all"], env);
  if (add.status !== 0) return fail("git add", add);
  const diff = git(tree.path, ["diff", "--cached", "--quiet"], env);
  if (diff.status === 0 && !merging) return;
  if (diff.status !== 1 && diff.status !== 0) return fail("git diff", diff);
  const turn = record.turns.length + 1;
  const paths = git(tree.path, ["diff", "--cached", "--name-only", "-z"], env);
  const message = changeMessage(
    record.project?.title,
    paths.stdout.split("\0"),
    record.project?.thread ?? tree.branch,
    turn,
  );
  const commit = git(
    tree.path,
    [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--no-verify",
      "-m",
      message.subject,
      "-m",
      message.body,
    ],
    env,
  );
  if (commit.status !== 0) return fail("git commit", commit);
  tree.head = git(tree.path, ["rev-parse", "HEAD"], env).stdout;
  tree.commits += 1;
  tree.error = null;
}

// Removes worktrees of finished workers idle for `days`. Branches stay, so the commits remain.
export function prune(
  dir: string,
  records: SessionRecord[],
  days: number,
  env: NodeJS.ProcessEnv,
  now = Date.now(),
): { handle: string; path: string; branch: string; error: string | null }[] {
  const pruned = [];
  for (const record of records) {
    const tree = record.worktree;
    if (record.project || tree === null || tree.removed || record.status === "running") continue;
    const idle = now - statSync(recordPath(dir, record.casmId)).mtimeMs;
    if (idle < days * 86400 * 1000) continue;
    const removed = git(tree.repo, ["worktree", "remove", "--force", tree.path], env);
    const error = removed.status === 0 ? null : removed.stderr.slice(-300);
    if (error === null) {
      tree.removed = true;
      saveRecord(dir, record);
    }
    pruned.push({ handle: record.aliases[0]!, path: tree.path, branch: tree.branch, error });
  }
  return pruned;
}
