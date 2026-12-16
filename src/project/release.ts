// Only a hub delivery receipt can enqueue code for a host check. Never execute an
// arbitrary new remote tip, or publish a newer commit than the detached checkout.
import { endpoint } from "./delivery.ts";
import { git, latestBase, repoGit } from "./git.ts";
import { append, COORD, listProjects, readConfig, readEvents, runningHostCheck } from "./store.ts";
import { startReleaseVerify, verifyKey, verifyOf } from "./verify.ts";

export function advanceRelease(dir: string, project: string, env = process.env) {
  const { release, repo, archivedAt } = readConfig(dir, project);
  if (!release || archivedAt) return;
  const { integration, verified, verify } = release;
  const events = readEvents(dir, project);
  const receipt = events.findLast(
    (event) =>
      event.kind === "delivery.progress" &&
      event.origin === "hub" &&
      event.stage === "merged" &&
      typeof event.remoteId === "string" &&
      event.into === integration,
  );
  if (!receipt) return;
  const candidate = String(receipt.commit);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate)) return;
  const about = ["release", integration, verified, receipt.remoteId].join(":");
  const last = events.findLast((e) => e.kind === "verify.started" && e.about === about);
  const result = verifyOf(events, about);
  if (result?.state === "running") return;
  const sameCommand = last?.commandKey === verifyKey(verify);
  const pending = last && sameCommand && !events.some((e) => e.releaseCheck === last.seq);
  const ancestor = (from: string, to: string) =>
    repoGit(repo, ["merge-base", "--is-ancestor", from, to], env).status === 0;
  const checkRemote = () => {
    if (endpoint(repo, env).remoteId !== receipt.remoteId)
      throw new Error("納品後に origin が変わりました");
    return latestBase(repo, integration, env);
  };
  if (pending && result && last) {
    const commit = String(last.commit);
    let reason = "";
    if (result.state !== "passed") {
      reason = result.reason ?? "検査失敗 (exit " + result.exitCode + ")";
    } else {
      const tip = checkRemote();
      const base = latestBase(repo, verified, env);
      if (!ancestor(commit, tip)) reason = "取り込み先の履歴が変わりました";
      else if (!ancestor(commit, base)) {
        if (!ancestor(base, commit)) reason = "早送りできません";
        else {
          const current = readConfig(dir, project);
          if (
            current.archivedAt ||
            current.repo !== repo ||
            JSON.stringify(current.release) !== JSON.stringify(release)
          )
            return;
          git(
            repo,
            [
              "push",
              "--no-follow-tags",
              "--recurse-submodules=no",
              "origin",
              commit + ":refs/heads/" + verified,
            ],
            env,
          );
        }
      }
    }
    append(dir, project, {
      origin: "hub",
      releaseCheck: last.seq,
      commit,
      ...(reason
        ? {
            kind: "message",
            thread: COORD,
            from: "hub",
            text: integration + " " + commit + " を " + verified + " に公開できません。 " + reason,
          }
        : { kind: "release.published" }),
    });
  }
  // The latest receipt replaces all queued work, without cancelling a running check.
  if (sameCommand && last?.commit === candidate) return;
  if (
    listProjects(dir).some((name) =>
      runningHostCheck(name === project ? events : readEvents(dir, name)),
    )
  )
    return;
  if (!ancestor(candidate, checkRemote()))
    throw new Error("納品したコミットが取り込み先にありません");
  startReleaseVerify(dir, env, project, about, verify, repo, candidate);
}
