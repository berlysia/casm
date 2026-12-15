// Evaluate a finished turn outside the ledger lock. Only a pass may enter prereview.
import type { Worktree } from "../worktree.ts";
import { candidateDiff, mergeConflicts, missingUiImage } from "./adopt.ts";
import { rejectionDetail } from "./thread-state.ts";
import { approvedDelivery } from "./delivery-state.ts";
import { git, isSshLocked, latestBase } from "./git.ts";
import type { SshGate } from "./ssh-watch.ts";
import type { Event, NewEvent, ProjectConfig } from "./store.ts";
import type { ThreadView } from "./types.ts";
import { verifyConfig, verifyKey, verifyOf } from "./verify.ts";

export type ReviewDecision =
  | { kind: "wait" }
  | { kind: "pass" }
  | { kind: "return" | "escalate"; reason: string };

export function returned(events: Event[], view: ThreadView) {
  return events.some(
    (e) =>
      e.kind === "message" &&
      e.origin === "hub" &&
      e.reviewReturn === true &&
      e.thread === view.thread &&
      e.casmId === view.casmId &&
      e.turn === view.turns,
  );
}

export function reviewHook(
  dir: string,
  project: string,
  config: ProjectConfig,
  events: Event[],
  view: ThreadView,
  tree: Worktree | null,
  env: NodeJS.ProcessEnv,
  ssh?: SshGate,
): ReviewDecision {
  const { thread } = view;
  if (returned(events, view)) return { kind: "wait" };
  if (approvedDelivery(events, thread) || view.delivery?.stage === "conflict")
    return { kind: "pass" };
  const problems: string[] = [];
  const verify = verifyConfig(config);
  let captureDeferred = false;
  if (tree && verify && !tree.removed) {
    const check = verifyOf(events, thread);
    const run = events.findLast(
      (e) => e.about === thread && (e.kind === "verify.started" || e.kind === "verify.skipped"),
    );
    if (check?.state === "running") return { kind: "wait" };
    if (
      !check ||
      check.commit !== tree.head ||
      run?.commandKey !== verifyKey(verify) ||
      run.approval !== undefined
    )
      return { kind: "escalate", reason: "最新の作業枝に対応する検証結果を確認できません" };
    captureDeferred = verify.screenshot === true && check.state === "skipped";
    if (check.state === "failed")
      problems.push(
        `verify 失敗（exit ${check.exitCode}） ${check.reason ?? ""}\n${check.tail?.slice(-1500) ?? ""}`,
      );
  }
  // A corrected turn must be able to pass. Historical rejections still block
  // automatic delivery independently via automaticBlock.
  const rejected = events.filter(
    (e) =>
      e.kind === "protocol.rejected" &&
      e.thread === thread &&
      e.casmId === view.casmId &&
      e.turn === view.turns,
  );
  for (const event of rejected)
    problems.push(
      "指示行の拒否: " +
        String(event.reason).slice(0, 300) +
        " — " +
        rejectionDetail(String(event.reason)),
    );
  if (tree && !tree.removed && !tree.error) {
    if (ssh?.blocked(thread)) return { kind: "wait" };
    try {
      const branch =
        events.findLast(
          (e) => e.thread === thread && (e.kind === "thread.created" || e.kind === "thread.base"),
        )?.defaultBranch ??
        config.defaultBranch ??
        "main";
      const target = view.targetRef ?? "refs/heads/" + branch;
      const base =
        target === "refs/heads/" + branch
          ? latestBase(tree.repo, String(branch), env)
          : git(tree.repo, ["rev-parse", "--verify", target], env);
      const { paths, fork } = candidateDiff(tree.repo, tree.base, base, tree.head, env);
      if (!captureDeferred && missingUiImage(dir, project, thread, events, paths))
        problems.push(
          "UI 変更のラスタ画像が棚にありません。画面を撮り file.put で棚に置いてください。",
        );
      const conflicts = mergeConflicts(tree.repo, fork, base, tree.head, env);
      if (conflicts)
        problems.push(`${target}（${base}）との衝突: ${conflicts.join(", ").slice(0, 1500)}`);
    } catch (error) {
      if (ssh && isSshLocked(error)) {
        ssh.wait(thread, error);
        return { kind: "wait" };
      }
      return { kind: "escalate", reason: "取り込み先との差分または棚画像を確認できません" };
    }
  }
  if (problems.length) return { kind: "return", reason: problems.join("\n") };
  if (captureDeferred)
    return { kind: "escalate", reason: "外部資料を参照したため、検査と撮影には納品案の承認が必要です" };
  // A future prereview can return the same decision here, before the locked append.
  return { kind: "pass" };
}

// Share the normal wake budget. A queued return is also the durable per-turn receipt.
export function reviewEvents(
  decision: ReviewDecision,
  report: NewEvent,
  events: Event[],
  view: ThreadView,
  config: ProjectConfig,
): NewEvent[] {
  if (decision.kind === "wait") return [];
  const verifySeq = verifyConfig(config) ? verifyOf(events, view.thread)?.seq : undefined;
  if (decision.kind === "pass") return [{ ...report, verifySeq }];
  const attempts = events.filter(
    (e) =>
      e.kind === "message" &&
      e.origin === "hub" &&
      e.thread === view.thread &&
      e.reviewReturn === true,
  ).length;
  if (
    decision.kind === "escalate" ||
    attempts >= 2 ||
    view.autonomousWakes >= config.autonomy.coordinatorTurns
  )
    return [{ ...report, verifySeq, reviewIssue: decision.reason }];
  return [
    {
      kind: "message",
      origin: "hub",
      thread: view.thread,
      from: "hub",
      reviewReturn: true,
      casmId: view.casmId,
      turn: view.turns,
      text: decision.reason,
      tainted: view.tainted,
    },
  ];
}
