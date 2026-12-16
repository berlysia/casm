// Integrate only into an explicitly selected local ref. compare-and-swap protects an advance
// while merge-tree runs, and no index or working directory participates in the merge.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { filesOf, readShelfFile, retiredShots, shelfRoot } from "./files.ts";
import { MISSING_UI_IMAGE, type DeliveryPlan, type Event } from "./types.ts";
import { failure } from "../state.ts";
import { git, repoGit } from "./git.ts";

export function mergeCommit(
  repo: string,
  before: string,
  head: string,
  tree: string,
  message: string,
  env: NodeJS.ProcessEnv,
) {
  return git(repo, ["commit-tree", tree, "-p", before, "-p", head, "-m", message], env);
}

export function integrate(
  repo: string,
  target: string,
  head: string,
  message: string,
  env: NodeJS.ProcessEnv,
): string {
  const before = git(repo, ["rev-parse", "--verify", target], env);
  if (repoGit(repo, ["merge-base", "--is-ancestor", head, before], env).status === 0) return before;
  const checkouts = git(repo, ["worktree", "list", "--porcelain"], env).split("\n");
  if (checkouts.includes("branch " + target))
    throw failure(4, "中間統合先は worktree で使用中です");
  const tree = git(repo, ["merge-tree", "--write-tree", before, head], env);
  const merged = mergeCommit(repo, before, head, tree, message, env);
  git(repo, ["update-ref", target, merged, before], env);
  return merged;
}

// Inspect both sides of renames. NUL delimiters preserve whitespace and newlines in paths.
export function inspectCandidate(
  dir: string,
  project: string,
  thread: string,
  events: Event[],
  plan: DeliveryPlan,
  start: string,
  base: string,
  env: NodeJS.ProcessEnv,
) {
  const { repo, head } = plan;
  if (!Number(git(repo, ["rev-list", "--count", start + ".." + head], env)))
    throw failure(4, "作業ブランチにコミットがありません");
  const { paths, fork } = candidateDiff(repo, start, base, head, env);
  const protectedPath = paths.find((p) =>
    /^(?:\.github\/|\.circleci\/|\.gitlab\/|\.buildkite\/|\.gitlab-ci\.yml$|Jenkinsfile$|azure-pipelines\.yml$|\.travis\.yml$|\.gitmodules$)|(?:^|\/)CODEOWNERS$/.test(
      p,
    ),
  );
  if (protectedPath) throw failure(4, "保護パスを変更しています: " + protectedPath);
  if (missingUiImage(dir, project, thread, events, paths))
    throw failure(4, MISSING_UI_IMAGE);
  return mergeConflicts(repo, fork, base, head, env);
}

export function candidateDiff(
  repo: string,
  start: string,
  base: string,
  head: string,
  env: NodeJS.ProcessEnv,
) {
  // If already published, inspect the thread's original range before authorizing cleanup.
  const fork = git(repo, ["merge-base", base, head], env);
  const paths = git(
    repo,
    ["diff", "--no-renames", "--name-only", "-z", fork === head ? start : fork, head],
    env,
  ).split("\0");
  return { paths, fork };
}

export function missingUiImage(
  dir: string,
  project: string,
  thread: string,
  events: Event[],
  paths: string[],
) {
  const changesUi = paths.some(
    (p) =>
      !/(?:^|\/)(?:__tests__|tests?)(?:\/|$)|\.(?:spec|test)\.[^/]+$/i.test(p) &&
      /(?:^|\/)(?:client|static)\/|\.(?:[jt]sx|css|scss|html?|vue|svelte)$/i.test(p),
  );
  const retired = retiredShots(events);
  return (
    changesUi &&
    !filesOf(events, thread, true).some((path) => {
      if (retired.has(path)) return true;
      if (!/\.(png|jpe?g|gif|webp)$/i.test(path)) return false;
      const file = readShelfFile(dir, project, path);
      if (!file?.bytes) return false;
      const data = readFileSync(join(shelfRoot(dir, project), path));
      return (
        data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
        data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")) ||
        /^GIF8[79]a/.test(data.toString("ascii", 0, 6)) ||
        (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP")
      );
    })
  );
}

export function mergeConflicts(
  repo: string,
  fork: string,
  base: string,
  head: string,
  env: NodeJS.ProcessEnv,
) {
  if (fork === base || fork === head) return null;
  const result = repoGit(
    repo,
    ["merge-tree", "--write-tree", "--name-only", "-z", base, head],
    env,
  );
  if (result.status === 0) return null;
  if (result.status !== 1) throw failure(4, "マージ可能性を確認できません");
  // Tree id, then NUL-delimited paths, then an empty field before diagnostics.
  return result.stdout.split("\0\0", 1)[0]!.split("\0").slice(1);
}

// Raw records include both modes and both object ids. Preserve even non-UTF8 path bytes.
function raw(repo: string, a: string, b: string, env: NodeJS.ProcessEnv) {
  const result = spawnSync(
    "git",
    [
      "-C",
      repo,
      "diff-tree",
      "--no-commit-id",
      "-r",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "--ignore-submodules=none",
      "-z",
      a,
      b,
    ],
    { env, timeout: 60000, maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.status !== 0 || result.error) throw failure(4, "変更パスを確認できません");
  return result.stdout;
}

function rawPaths(diff: Buffer) {
  return diff
    .toString("latin1")
    .split("\0")
    .filter((_, i) => i % 2 === 1);
}

function unchanged(
  repo: string,
  head: string,
  bases: string[],
  tree: string,
  env: NodeJS.ProcessEnv,
) {
  const base = bases.at(-1)!;
  const fork = git(repo, ["merge-base", "--all", base, head], env);
  if (!fork || fork.includes("\n") || fork === head) return false;
  const work = raw(repo, fork, head, env);
  if (!work.length || !work.equals(raw(repo, base, tree, env))) return false;
  const changed = new Set(rawPaths(work));
  return bases.every((b) => !rawPaths(raw(repo, fork, b, env)).some((path) => changed.has(path)));
}

function mergeResult(repo: string, head: string, base: string, env: NodeJS.ProcessEnv) {
  return git(
    repo,
    ["-c", "merge.renormalize=false", "merge-tree", "--write-tree", "--no-messages", head, base],
    env,
  );
}

export function canMechanicalSync(
  repo: string,
  head: string,
  base: string,
  minBase: string | null,
  env = process.env,
  expectedTree?: string,
) {
  env = { ...env, GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: devNull };
  try {
    if (minBase && repoGit(repo, ["merge-base", "--is-ancestor", minBase, base], env).status !== 0)
      return false;
    const tree = mergeResult(repo, head, base, env);
    return (!expectedTree || tree === expectedTree) && unchanged(repo, head, [base], tree, env);
  } catch {
    return false;
  }
}

export function mechanicalBaseSync(
  repo: string,
  fromHead: string,
  toHead: string,
  targetTip: string,
  minBase: string | null,
  env = process.env,
) {
  env = { ...env, GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: devNull };
  try {
    const bases: string[] = [];
    let tip = targetTip;
    let current = toHead;
    while (current !== fromHead) {
      if (bases.length >= 32) return false;
      const parents = git(repo, ["rev-list", "--parents", "-n", "1", current], env).split(" ");
      const [commit, first, second] = parents;
      if (parents.length !== 3 || commit !== current || !first || !second) return false;
      if (repoGit(repo, ["merge-base", "--is-ancestor", second, tip], env).status !== 0)
        return false;
      if (
        mergeResult(repo, first, second, env) !== git(repo, ["rev-parse", current + "^{tree}"], env)
      )
        return false;
      bases.unshift(second);
      tip = second;
      current = first;
    }
    if (
      !bases.length ||
      (minBase && repoGit(repo, ["merge-base", "--is-ancestor", minBase, tip], env).status !== 0)
    )
      return false;
    return unchanged(repo, fromHead, bases, toHead, env);
  } catch {
    return false;
  }
}
