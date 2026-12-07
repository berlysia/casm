// Integrate only into an explicitly selected local ref. compare-and-swap protects an advance
// while merge-tree runs, and no index or working directory participates in the merge.
import { failure } from "../state.ts";
import { git, repoGit } from "./git.ts";

export function integrate(
  repo: string,
  target: string,
  head: string,
  env: NodeJS.ProcessEnv,
): string {
  const before = git(repo, ["rev-parse", "--verify", target], env);
  if (repoGit(repo, ["merge-base", "--is-ancestor", head, before], env).status === 0) return before;
  const checkouts = git(repo, ["worktree", "list", "--porcelain"], env).split("\n");
  if (checkouts.includes("branch " + target))
    throw failure(4, "中間統合先は worktree で使用中です");
  const tree = git(repo, ["merge-tree", "--write-tree", before, head], env);
  const merged = git(
    repo,
    ["commit-tree", tree, "-p", before, "-p", head, "-m", "Integrate casm work into " + target],
    env,
  );
  git(repo, ["update-ref", target, merged, before], env);
  return merged;
}
