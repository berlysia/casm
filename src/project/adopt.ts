// Integrate only into an explicitly selected local ref. compare-and-swap protects an advance
// while merge-tree runs, and no index or working directory participates in the merge.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { filesOf, readShelfFile, shelfRoot } from "./files.ts";
import type { DeliveryPlan, Event } from "./types.ts";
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
): void {
  const { repo, head } = plan;
  if (!Number(git(repo, ["rev-list", "--count", start + ".." + head], env)))
    throw failure(4, "作業枝にコミットがありません");
  // If already published, inspect the thread's original range before authorizing cleanup.
  const fork = git(repo, ["merge-base", base, head], env);
  const paths = git(
    repo,
    ["diff", "--no-renames", "--name-only", "-z", fork === head ? start : fork, head],
    env,
  ).split("\0");
  const protectedPath = paths.find((p) =>
    /^(?:\.github\/|\.circleci\/|\.gitlab\/|\.buildkite\/|\.gitlab-ci\.yml$|Jenkinsfile$|azure-pipelines\.yml$|\.travis\.yml$|\.gitmodules$)|(?:^|\/)CODEOWNERS$/.test(
      p,
    ),
  );
  if (protectedPath) throw failure(4, "保護パスを変更しています: " + protectedPath);
  const changesUi = paths.some(
    (p) =>
      !/(?:^|\/)(?:__tests__|tests?)(?:\/|$)|\.(?:spec|test)\.[^/]+$/i.test(p) &&
      /(?:^|\/)(?:client|static)\/|\.(?:[jt]sx|css|scss|html?|vue|svelte)$/i.test(p),
  );
  if (
    changesUi &&
    !filesOf(events, thread).some((path) => {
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
  )
    throw failure(4, "UI 変更のラスタ画像がスレッドの棚にありません");
  if (fork !== base && fork !== head) {
    const result = repoGit(repo, ["merge-tree", "--write-tree", base, head], env);
    if (result.status === 1) throw failure(4, "既定の枝との衝突があります");
    if (result.status !== 0) throw failure(4, "マージ可能性を確認できません");
  }
}
