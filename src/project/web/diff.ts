// What a thread changed: the commits on its worktree branch since it branched, read-only.
import { execFileSync } from "node:child_process";
import type { ThreadView } from "../derive.ts";
import { readRecord } from "../../state.ts";

export const DIFF_LIMIT = 256 * 1024;
export type ThreadDiff = {
  branch: string;
  files: string;
  patch: string;
  truncated: boolean;
} | null;

export function threadDiff(dir: string, view: ThreadView): ThreadDiff {
  if (view.casmId === null) return null;
  let worktree;
  try {
    worktree = readRecord(dir, view.casmId).worktree;
  } catch {
    return null;
  }
  if (worktree === null || !/^casm\/[0-9a-f]{8}$/.test(worktree.branch)) return null;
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
    return { branch: worktree.branch, files, patch, truncated };
  } catch {
    return null;
  }
}
