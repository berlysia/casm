// casm project: take a thread's work into the project's repository. The person does this (tty or
// passkey) together with closing the thread as adopted: the thread's branch is merged with --no-ff
// into the branch checked out in the repository the worktree came from.
import { existsSync } from "node:fs";
import { threadView, recordLookup, branchRef, repoGit } from "./thread.ts";
import { execFileSync } from "node:child_process";
import { readEvents } from "./store.ts";
import { readRecord, failure } from "../state.ts";
import type { ThreadView } from "./derive.ts";

export type MergeSnapshot = { merge: true; head: string; targetRef: string; branch: string };
export function mergeSnapshot(
  dir: string,
  project: string,
  thread: string,
  target: unknown,
  checkingBound = false,
) {
  const view = threadView(dir, project, thread);
  const record = view.casmId ? recordLookup(dir)(view.casmId) : null;
  const tree = record?.worktree;
  if (
    !tree ||
    record.mode !== "worktree" ||
    record.status !== "done" ||
    tree.error ||
    view.state === "done" ||
    tree.commits < 1 ||
    tree.head === tree.base ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree.head)
  )
    throw failure(2, "Thread has no worktree branch with a finished snapshot");
  let selected = target === undefined ? view.targetRef : target;
  if (target === undefined && selected === null) {
    // Older ledgers did not record a target. A recorded null means the worker started detached.
    const created = readEvents(dir, project).find((e) => e.seq === view.createdSeq);
    if (created && !Object.hasOwn(created, "targetRef"))
      selected = repoGit(tree.repo, ["symbolic-ref", "-q", "HEAD"]).stdout?.trim();
  }
  const targetRef = branchRef(tree.repo, selected);
  const source = branchRef(tree.repo, tree.branch);
  if (
    source === targetRef ||
    repoGit(tree.repo, ["rev-parse", "--verify", source]).stdout?.trim() !== tree.head
  )
    throw failure(
      checkingBound ? 4 : 2,
      "The source branch no longer matches the snapshot or is the target",
    );
  return { repo: tree.repo, merge: true as const, targetRef, head: tree.head, branch: tree.branch };
}

export function checkMerge(repo: string, bound: MergeSnapshot): void {
  const status = repoGit(repo, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (
    status.status !== 0 ||
    status.stdout ||
    repoGit(repo, ["symbolic-ref", "-q", "HEAD"]).stdout?.trim() !== bound.targetRef
  )
    throw failure(4, "Check out the target branch with a clean working tree before merging");
  if (repoGit(repo, ["merge-base", "--is-ancestor", bound.head, bound.targetRef]).status === 0)
    throw failure(4, "The target already contains this snapshot");
  for (const name of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
  ]) {
    const path = repoGit(repo, ["rev-parse", "--path-format=absolute", "--git-path", name]);
    if (path.status !== 0 || existsSync(path.stdout.trim()))
      throw failure(4, "Another Git operation is in progress");
  }
}

export type Adoption = { branch: string; into: string; commit: string };

const BRANCH = /^casm\/[0-9a-f]{8}$/;

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" },
  }).trim();
}
function stderrOf(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  const text =
    typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString() : "";
  return (text.trim() || (error as Error).message).slice(0, 400);
}

// Checks what can be checked before the person signs, so a refusal comes before the passkey.
export function adoptionTarget(dir: string, view: ThreadView): { repo: string; branch: string } {
  if (view.state === "working" || view.state === "waiting")
    throw failure(
      2,
      `The thread is ${view.state}; adopt it after its turn ends — 作業が終わってから取り込む`,
    );
  if (view.casmId === null) throw failure(2, "The thread has no worker — 取り込むブランチがない");
  const worktree = readRecord(dir, view.casmId).worktree;
  if (worktree === null || !BRANCH.test(worktree.branch))
    throw failure(
      2,
      "The thread has no worktree branch (read-only or in-place) — 取り込むブランチがない",
    );
  try {
    git(worktree.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${worktree.branch}`]);
  } catch {
    throw failure(2, `Branch ${worktree.branch} is gone from ${worktree.repo}`);
  }
  let into: string;
  try {
    into = git(worktree.repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  } catch {
    throw failure(
      2,
      `${worktree.repo} has a detached HEAD — 取り込み先のブランチを checkout しておく`,
    );
  }
  if (into === worktree.branch)
    throw failure(2, `${worktree.repo} has the thread's branch checked out`);
  if (git(worktree.repo, ["status", "--porcelain", "--untracked-files=no"]) !== "")
    throw failure(
      2,
      `${worktree.repo} has uncommitted changes on ${into} — commit か stash をしてから取り込む`,
    );
  return { repo: worktree.repo, branch: worktree.branch };
}

// Merges the thread's branch into the checked-out branch; on any failure the merge is aborted and
// the repository is left as it was.
export function adopt(dir: string, view: ThreadView): Adoption {
  const { repo, branch } = adoptionTarget(dir, view);
  const into = git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const title = view.title.replace(/\s+/g, " ").slice(0, 80);
  return mergeBranch(
    repo,
    branch,
    into,
    `refs/heads/${branch}`,
    `Merge casm thread ${view.thread}: ${title}`,
    1,
  );
}
export function mergeBranch(
  repo: string,
  branch: string,
  into: string,
  revision: string,
  message: string,
  errorCode: number,
): Adoption {
  const before = git(repo, ["rev-parse", "HEAD"]);
  try {
    git(repo, [
      "merge",
      "--no-autostash",
      "--no-overwrite-ignore",
      "--commit",
      "--no-squash",
      "--no-ff",
      "--no-edit",
      "-m",
      message,
      revision,
    ]);
  } catch (error) {
    const reason = stderrOf(error);
    try {
      git(repo, ["merge", "--abort"]);
    } catch {
      // nothing to abort (the merge did not start)
    }
    if (git(repo, ["rev-parse", "HEAD"]) !== before) git(repo, ["reset", "--keep", before]);
    throw failure(errorCode, `Merge of ${branch} into ${into} failed and was undone: ${reason}`);
  }
  return { branch, into, commit: git(repo, ["rev-parse", "HEAD"]) };
}
