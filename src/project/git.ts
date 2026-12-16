// Resolve project branches without reading or changing the checkout's index or HEAD.
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import type { SessionRecord } from "../state.ts";
import { failure } from "../state.ts";

export function repoGit(repo: string, args: string[], env = process.env, timeoutMs?: number) {
  return spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, GIT_TERMINAL_PROMPT: "0" },
    timeout: timeoutMs ?? 60_000,
    ...(timeoutMs !== undefined && { killSignal: "SIGKILL" as const }),
  });
}
export function git(repo: string, args: string[], env = process.env): string {
  const result = repoGit(repo, args, env);
  if (result.status !== 0) {
    const message = result.stderr?.trim() || result.error?.message || "git " + args[0] + " failed";
    // Keep an actionable SSH diagnostic even when Git appends a long generic footer.
    const diagnostic = message.split("\n").find(isSshLocked);
    throw failure(4, diagnostic ? diagnostic.slice(0, 600) : message.slice(-600));
  }
  return result.stdout.trim();
}
export function hasOrigin(repo: string, env = process.env): boolean {
  return repoGit(repo, ["remote", "get-url", "origin"], env).status === 0;
}
export function defaultBranch(
  repo: string,
  fallback: string | { integration: string } = "main",
  env = process.env,
): string {
  if (typeof fallback !== "string") {
    git(repo, ["check-ref-format", "--branch", fallback.integration], env);
    return fallback.integration;
  }
  let branch = fallback;
  if (hasOrigin(repo, env)) {
    const symbolic = repoGit(repo, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], env);
    if (symbolic.stdout?.trim().startsWith("refs/remotes/origin/"))
      branch = symbolic.stdout.trim().slice("refs/remotes/origin/".length);
    else {
      const remote = git(repo, ["ls-remote", "--symref", "origin", "HEAD"], env);
      const match = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(remote);
      if (!match) throw failure(2, "Cannot resolve the default branch of origin");
      branch = match[1]!;
    }
  }
  git(repo, ["check-ref-format", "refs/heads/" + branch], env);
  return branch;
}
export function latestBase(repo: string, branch: string, env = process.env): string {
  const ref = "refs/heads/" + branch;
  git(repo, ["check-ref-format", ref], env);
  if (!hasOrigin(repo, env)) return git(repo, ["rev-parse", "--verify", ref], env);
  const tracking = "refs/remotes/origin/" + branch;
  git(repo, ["fetch", "--no-tags", "origin", "+" + ref + ":" + tracking], env);
  return git(repo, ["rev-parse", "--verify", tracking], env);
}

// A project can have local-only work before its first thread exists. Refresh the tracking
// ref used by the coordinator without switching or updating the user's branch.
const lastObservation = new Map<string, number>();
export function observeCheckout(
  repo: string,
  fallback: string | { integration: string } | undefined,
  env: NodeJS.ProcessEnv,
) {
  if ((lastObservation.get(repo) ?? 0) + 60_000 > Date.now()) return;
  lastObservation.set(repo, Date.now());
  if (!hasOrigin(repo, env)) return;
  try {
    const base = defaultBranch(repo, fallback, env);
    if (repoGit(repo, ["symbolic-ref", "-q", "--short", "HEAD"], env).stdout?.trim() === base)
      return;
    latestBase(repo, base, env);
    if (
      typeof fallback !== "object" &&
      repoGit(repo, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], env).status !== 0
    )
      git(repo, ["remote", "set-head", "origin", base], env);
  } catch (error) {
    if (isSshLocked(error)) lastObservation.delete(repo);
    throw error;
  }
}

export function isSshLocked(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bssh-route:\s*no key in the agent\b|\bkeys\s+ssh\s+unlock\b|\bpermission denied\s*\(publickey(?:,[\w-]+)*\)/i.test(
    message,
  );
}

export function resumeLocationProblem(record: SessionRecord, run = repoGit): string | null {
  const tree = record.worktree;
  if (
    record.mode === "worktree" &&
    (!tree ||
      tree.removed ||
      tree.path !== record.cwd ||
      run(tree.path, ["symbolic-ref", "-q", "HEAD"]).stdout?.trim() !==
        "refs/heads/" + tree.branch ||
      !run(tree.repo, ["worktree", "list", "--porcelain", "-z"])
        .stdout?.split("\0\0")
        .some(
          (entry) =>
            entry.split("\0")[0] === "worktree " + tree.path &&
            entry.split("\0").includes("branch refs/heads/" + tree.branch),
        ))
  )
    return "再開に必要な worktree が失われています";
  if (!statSync(record.cwd, { throwIfNoEntry: false })?.isDirectory())
    return "再開に必要な作業ディレクトリがありません";
  return null;
}
