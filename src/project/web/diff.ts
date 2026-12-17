// What a thread changed: the commits on its worktree branch since it branched, read-only.
import { workBranches } from "../branch.ts";
import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import type { ThreadView } from "../derive.ts";
import { readRecord } from "../../state.ts";
import type { ThreadDiff } from "./types.ts";

export type { ThreadDiff } from "./types.ts";

const execute = promisify(execFile);
export const DIFF_LIMIT = 256 * 1024;

// Count paths once even when a file has both staged and unstaged changes.
// Do not expose untracked contents or include them in the merge preview.
export async function uncommittedCount(path: string): Promise<number | undefined> {
  try {
    const { stdout: status } = await execute(
      "git",
      [
        "--no-optional-locks",
        "-C",
        path,
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "--untracked-files=all",
      ],
      {
        encoding: "utf8",
        timeout: 1500,
        maxBuffer: DIFF_LIMIT * 4,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
      },
    );
    return status.split("\0").length - 1;
  } catch {
    // A removed or unavailable worktree must not hide the committed patch.
    return undefined;
  }
}

export async function threadDiff(dir: string, view: ThreadView): Promise<ThreadDiff> {
  if (view.casmId === null) return null;
  let worktree;
  try {
    worktree = readRecord(dir, view.casmId).worktree;
  } catch {
    return null;
  }
  if (worktree === null || !workBranches(view.casmId).includes(worktree.branch)) return null;
  if (!/^[0-9a-f]{40,64}$/.test(worktree.base)) return null;
  const git = (args: string[]): string =>
    execFileSync("git", ["-C", worktree.repo, ...args], {
      encoding: "utf8",
      maxBuffer: DIFF_LIMIT * 4,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_PAGER: "cat", GIT_CONFIG_NOSYSTEM: "1" },
    });
  const range = `${worktree.base}..refs/heads/${worktree.branch}`;
  try {
    // Wide enough that git never abbreviates a path to ".../name"; the window wraps it.
    const files = git([
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--stat=10000,10000",
      "--stat-graph-width=10",
      range,
    ]);
    const full = git(["diff", "--no-color", "--no-ext-diff", range]);
    const truncated = Buffer.byteLength(full) > DIFF_LIMIT;
    const patch = truncated ? Buffer.from(full).subarray(0, DIFF_LIMIT).toString("utf8") : full;
    return {
      branch: worktree.branch,
      files,
      patch,
      truncated,
      uncommitted: worktree.removed ? undefined : await uncommittedCount(worktree.path),
    };
  } catch {
    return null;
  }
}
