// Writing workers get a git worktree and branch of their own, so parallel workers and the caller
// never write the same files. The worker cannot commit (the worktree's git metadata lives in the
// caller's .git, outside the worker sandbox), so the supervisor snapshots each turn as a commit.
import type { Proto } from "./project/protocol.ts";
import { changeMessage, fallbackSubject, publication } from "./project/change-message.ts";
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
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
    stdout: (args.includes("-z") ? result.stdout : result.stdout?.trim()) ?? "",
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

const HEAD_STEP = "head";

// A worker may commit, merge or amend on its own branch (for example after a person approved a
// conflict resolution). Record the real tip so verification and approvals, which are bound to
// tree.head, are redone for it instead of silently applying to the stale recorded commit.
// Returns a problem when the worktree left its branch or dropped the base from its history.
function syncHead(tree: Worktree, env: NodeJS.ProcessEnv): string | null {
  const ref = git(tree.path, ["symbolic-ref", "-q", "HEAD"], env);
  if (ref.status !== 0 || ref.stdout !== "refs/heads/" + tree.branch)
    return `worktree is not on ${tree.branch}: ${ref.stdout || "detached HEAD"}`;
  const actual = git(tree.path, ["rev-parse", "--verify", "HEAD^{commit}"], env);
  if (actual.status !== 0 || !actual.stdout) return actual.stderr || "HEAD cannot be resolved";
  const ancestor = (older: string) =>
    git(tree.path, ["merge-base", "--is-ancestor", older, actual.stdout], env).status === 0;
  if (actual.stdout !== tree.head) {
    // Fast-forward: count the new first-parent commits. A rewrite (amend, reset, rebase) can drop
    // recorded commits, so recount from the base.
    const from = ancestor(tree.head) ? tree.head : tree.base;
    const count = git(tree.path, ["rev-list", "--count", "--first-parent", `${from}..HEAD`], env);
    const added = Number.parseInt(count.stdout, 10) || 0;
    tree.commits = from === tree.head ? tree.commits + added : Math.max(added, 1);
    tree.head = actual.stdout;
  }
  if (!ancestor(tree.base)) return `base ${tree.base} is no longer in the history of HEAD`;
  // Only a problem found by this check is cleared here. Other failures stay until a commit.
  if (tree.error?.startsWith(HEAD_STEP + ": ")) tree.error = null;
  return null;
}

// Commits what the worker left in its worktree. A failure is recorded, never fatal to the turn.
export function snapshot(
  record: SessionRecord,
  env: NodeJS.ProcessEnv,
  drafts: Proto[] = [],
  publishOutbox?: () => void,
): void {
  const tree = record.worktree;
  if (tree === null || tree.removed || record.agyReadOnlyFallback) return;
  const fail = (step: string, result: { stderr: string }): void => {
    tree.error = `${step}: ${result.stderr.slice(-300)}`;
  };
  const moved = syncHead(tree, env);
  if (moved) return fail(HEAD_STEP, { stderr: moved });
  const reserved = record.project?.role === "thread" && record.mode === "worktree";
  if (reserved) {
    const outbox = join(tree.path, ".casm-outbox");
    try {
      if (lstatSync(outbox, { throwIfNoEntry: false })) {
        // Never remove repository content in a project that already uses this name.
        const tracked = git(
          tree.path,
          ["ls-files", "--with-tree=HEAD", "--", ":(icase).casm-outbox"],
          env,
        );
        if (tracked.status !== 0 || tracked.stdout || realpathSync(tree.path) !== tree.path)
          return fail("outbox", { stderr: "unsafe or tracked .casm-outbox" });
        publishOutbox?.();
        rmSync(outbox, { recursive: true, force: true });
      }
      if (tree.error?.startsWith("outbox: ")) tree.error = null;
    } catch (error) {
      return fail("outbox", { stderr: (error as Error).message });
    }
  }
  const merging = git(tree.path, ["rev-parse", "--verify", "MERGE_HEAD"], env).status === 0;
  if (merging && git(tree.path, ["diff", "--check"], env).stdout.includes("conflict marker"))
    return fail("merge", { stderr: "unresolved conflict markers" });
  const add = git(
    tree.path,
    ["add", "--all", ...(reserved ? ["--", ".", ":(exclude).casm-outbox"] : [])],
    env,
  );
  if (add.status !== 0) return fail("git add", add);
  const diff = git(tree.path, ["diff", "--cached", "--quiet"], env);
  const thread = record.project?.thread ?? tree.branch;
  const pr = drafts.findLast((p) => p.kind === "pr");
  if (diff.status === 0 && !merging) {
    if (pr)
      record.copy = { head: tree.head, ...publication(pr, fallbackSubject([], tree.head), thread) };
    return;
  }
  if (diff.status !== 1 && diff.status !== 0) return fail("git diff", diff);
  const turn = record.turns.length + 1;
  const run = (args: string[]) => git(tree.path, args, env);
  const names = run(["diff", "--cached", "--no-renames", "--name-status", "-z"]);
  const entries = names.status === 0 ? names.stdout.split("\0") : [];
  const status = new Map<string, string>();
  for (let i = 0; i + 1 < entries.length; i += 2) status.set(entries[i + 1]!, entries[i]!);
  const paths = [...status.keys()];
  // An already staged path could survive the exclusion even after its removal on disk.
  if (reserved && (names.status !== 0 || paths.some((p) => /^\.casm-outbox(?:\/|$)/.test(p))))
    return fail("outbox", { stderr: "cannot exclude .casm-outbox from the index" });
  const pending = new Set(paths);
  const commits = drafts.filter((p) => p.kind === "commit");
  const used = new Set(
    run(["log", "--first-parent", "--format=%s", tree.base + "..HEAD"]).stdout.split("\n"),
  );
  const id = run(["write-tree"]).stdout || tree.head;
  const save = (draft: Proto | undefined, files: string[], partial: boolean) => {
    const action = merging
      ? "統合"
      : files.length && files.every((p) => status.get(p) === "A")
        ? "追加"
        : files.length && files.every((p) => status.get(p) === "D")
          ? "削除"
          : "更新";
    const alternative = fallbackSubject(files, id, action);
    const message = changeMessage(draft, alternative, thread, turn);
    if (used.has(message.subject) || message.subject === record.project?.title)
      message.subject = alternative;
    const result = run([
      "--literal-pathspecs",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--no-verify",
      "--cleanup=verbatim",
      "-m",
      message.subject,
      "-m",
      message.body,
      ...(partial ? ["--only", "--", ...files] : []),
    ]);
    if (result.status !== 0) return result;
    used.add(message.subject);
    tree.head = run(["rev-parse", "HEAD"]).stdout;
    tree.commits++;
    tree.error = null;
    for (const path of files) pending.delete(path);
    return null;
  };
  // Never pass unverified pathspecs to Git. A merge must commit the entire index.
  // If a partial commit cannot be made, the final snapshot still takes everything left.
  let whole = commits.length === 1 && (!commits[0]!.paths || merging) ? commits[0] : undefined;
  if (!merging && !whole) {
    for (const draft of commits) {
      const files = draft.paths as string[] | undefined;
      if (!files || new Set(files).size !== files.length || !files.every((p) => pending.has(p)))
        continue;
      if (files.length === pending.size) {
        whole = draft;
        break;
      }
      // A deleted file replaced by a directory can match descendants even as a literal.
      if (
        files.some((file) =>
          paths.some((path) => path.startsWith(file + "/") || file.startsWith(path + "/")),
        )
      )
        break;
      if (save(draft, files, true)) break;
    }
  }
  const error = save(whole, [...pending], false);
  if (error) return fail("git commit", error);
  if (pr)
    record.copy = {
      head: tree.head,
      ...publication(pr, fallbackSubject(paths, tree.head, "統合"), thread),
    };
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
