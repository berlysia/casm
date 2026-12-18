import { workBranches } from "./branch.ts";
// Evaluate a finished turn outside the ledger lock. Only a pass may enter prereview.
import type { SessionRecord } from "../state.ts";
import type { Worktree } from "../worktree.ts";
import { candidateDiff, mergeConflicts, missingUiImage } from "./adopt.ts";
import { docsOrTestsOnly } from "./independent-review.ts";
import { verifyWaitOf } from "./verify.ts";
import { rejectionDetail } from "./thread-state.ts";
import { approvedDelivery } from "./delivery-state.ts";
import { git, hasOrigin, isSshLocked, latestBase, repoGit, resumeLocationProblem } from "./git.ts";
import type { SshGate } from "./ssh-watch.ts";
import type { Event, NewEvent, ProjectConfig } from "./store.ts";
import { READ_ONLY_CONFLICT, type ThreadView } from "./types.ts";
import { movedDuringCheck, verifyConfig, verifyKey, verifyOf } from "./verify.ts";
import { withSeen } from "./taint-basis.ts";

type Conflict = { branch: string; base: string; tree: Worktree };

function reviewBranch(events: Event[], thread: string, config: ProjectConfig) {
  return String(
    events.findLast(
      (e) => e.thread === thread && (e.kind === "thread.created" || e.kind === "thread.base"),
    )?.defaultBranch ??
      config.defaultBranch ??
      "main",
  );
}

// docsOnly: the diff against the target touches only documents and tests (unset when unread).
// verifyOnly: the failed check is the only problem, so a passing retry of it settles the review.
export type ReviewDecision =
  | { kind: "wait" }
  | { kind: "pass"; docsOnly?: boolean | undefined }
  | {
      kind: "return";
      reason: string;
      conflict?: Conflict;
      docsOnly?: boolean | undefined;
      verifyOnly?: boolean;
    }
  | {
      kind: "escalate";
      reason: string;
      docsOnly?: boolean | undefined;
      verifyOnly?: boolean;
      conflictDeferred?: boolean;
    };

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
  let docsOnly: boolean | undefined;
  let repeated = false;
  let verifyFailed = false;
  let conflictDeferred = false;
  if (tree && verify && !tree.removed) {
    const check = verifyOf(events, thread);
    const run = events.findLast(
      (e) => e.about === thread && (e.kind === "verify.started" || e.kind === "verify.skipped"),
    );
    if (check?.state === "running") return { kind: "wait" };
    // The check of this head waits for another host check to finish.
    const waiting = verifyWaitOf(events, thread);
    if (waiting && waiting.approval === undefined) return { kind: "wait" };
    if (
      !check ||
      check.commit !== tree.head ||
      run?.commandKey !== verifyKey(verify) ||
      run.approval !== undefined
    )
      return { kind: "escalate", reason: "最新の作業ブランチに対応する検証結果を確認できません" };
    captureDeferred = verify.screenshot === true && check.state === "skipped";
    // Not the worker's fault: report it instead of spending an automatic return.
    if (check.state === "failed" && movedDuringCheck(events, run.seq))
      return { kind: "escalate", reason: check.reason ?? "検査中に作業ブランチが更新されました" };
    // The branch is unchanged and so is the result: another return would repeat the same words.
    // The coordinator decides whether to retry the check or what to ask the thread; the turn's
    // other problems still go with it.
    repeated =
      check.state === "failed" &&
      events.some(
        (e) =>
          e.kind === "message" &&
          e.origin === "hub" &&
          e.reviewReturn === true &&
          e.thread === thread &&
          e.verifySeq === check.seq,
      );
    verifyFailed = check.state === "failed";
    if (verifyFailed)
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
      const branch = reviewBranch(events, thread, config);
      const target = view.targetRef ?? "refs/heads/" + branch;
      const base =
        target === "refs/heads/" + branch
          ? latestBase(tree.repo, branch, env)
          : git(tree.repo, ["rev-parse", "--verify", target], env);
      const { paths, fork } = candidateDiff(tree.repo, tree.base, base, tree.head, env);
      docsOnly = docsOrTestsOnly(paths);
      if (!captureDeferred && missingUiImage(dir, project, thread, events, paths))
        problems.push(
          "UI 変更のラスタ画像がファイル一覧にありません。画面を撮り file.put でファイル一覧に保存してください。",
        );
      const conflicts = mergeConflicts(tree.repo, fork, base, tree.head, env);
      if (conflicts) {
        problems.push(`${target}（${base}）との衝突: ${conflicts.join(", ").slice(0, 1500)}`);
        if (target === "refs/heads/" + branch && !repeated)
          return {
            kind: "return",
            reason: problems.join("\n"),
            conflict: { branch, base, tree: { ...tree } },
            docsOnly,
          };
        // Do not let a later automatic delivery sweep return the same reported conflict.
        conflictDeferred = repeated && target === "refs/heads/" + branch;
      }
    } catch (error) {
      if (ssh && isSshLocked(error)) {
        ssh.wait(thread, error);
        return { kind: "wait" };
      }
      return { kind: "escalate", reason: "取り込み先との差分またはファイル一覧の画像を確認できません" };
    }
  }
  const verifyOnly = verifyFailed && problems.length === 1;
  if (repeated)
    return {
      kind: "escalate",
      reason: [
        "同じ検査結果ですでに一度差し戻しました。作業ブランチは変わっていません。" +
          "作業ブランチの変更と関係ない失敗なら検査のやり直し（verify.retry）を、そうでなければ担当への直しの依頼を判断してください。",
        ...problems,
      ].join("\n"),
      docsOnly,
      verifyOnly,
      ...(conflictDeferred && { conflictDeferred }),
    };
  if (problems.length)
    return { kind: "return", reason: problems.join("\n"), docsOnly, verifyOnly };
  if (captureDeferred)
    return {
      kind: "escalate",
      reason: withSeen("外部資料を参照したため、検査と撮影には納品案の承認が必要です", view),
      docsOnly,
    };
  // A future prereview can return the same decision here, before the locked append.
  return { kind: "pass", docsOnly };
}

// Both locks are held. Use only the fetched object, never fetch under the ledger lock.
function expandConflict(conflict: Conflict, record: SessionRecord, env: NodeJS.ProcessEnv) {
  const { branch, base, tree } = conflict;
  const { path, repo, head } = tree;
  const current = record.worktree;
  if (
    record.mode !== "worktree" ||
    !record.write ||
    record.cloud ||
    record.status !== "done" ||
    !current ||
    current.removed ||
    current.error ||
    current.path !== path ||
    current.repo !== repo ||
    current.head !== head ||
    current.branch !== tree.branch ||
    !workBranches(record.casmId).includes(current.branch) ||
    resumeLocationProblem(record, (cwd, args) => repoGit(cwd, args, env))
  )
    return false;
  const ref = (hasOrigin(repo, env) ? "refs/remotes/origin/" : "refs/heads/") + branch;
  if (
    git(repo, ["rev-parse", "--verify", ref], env) !== base ||
    git(path, ["rev-parse", "HEAD"], env) !== head ||
    repoGit(path, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], env).status !== 1 ||
    git(path, ["status", "--porcelain", "--untracked-files=all"], env)
  )
    return false;
  const merge = repoGit(
    path,
    [
      "-c",
      "rerere.enabled=false",
      "merge",
      "--no-ff",
      "--no-commit",
      "--no-autostash",
      "--no-overwrite-ignore",
      base,
    ],
    env,
  );
  return (
    merge.status === 1 &&
    git(path, ["rev-parse", "MERGE_HEAD"], env) === base &&
    git(path, ["rev-parse", "HEAD"], env) === head &&
    !!git(path, ["ls-files", "-u"], env)
  );
}

// Share the normal wake budget. A queued return is also the durable per-turn receipt.
export function reviewEvents(
  decision: ReviewDecision,
  reported: NewEvent,
  events: Event[],
  view: ThreadView,
  config: ProjectConfig,
  record: SessionRecord | null,
  env: NodeJS.ProcessEnv,
): NewEvent[] {
  if (decision.kind === "wait") return [];
  const verifySeq = verifyConfig(config) ? verifyOf(events, view.thread)?.seq : undefined;
  // Kept on the report so the ledger alone tells whether held work needs an independent check.
  const report =
    decision.docsOnly === undefined
      ? reported
      : { ...reported, docsOnly: decision.docsOnly };
  if (decision.kind === "pass") return [{ ...report, verifySeq }];
  const result =
    decision.kind === "escalate"
      ? decision.reason
      : returnWork(decision, events, view, config, record, env, verifySeq);
  const deferred = decision.kind === "return" ? decision.conflict : decision.conflictDeferred;
  return typeof result === "string"
    ? [
        {
          ...report,
          verifySeq,
          reviewIssue: result,
          ...(decision.verifyOnly === true && { verifyOnly: true }),
          ...(deferred && { conflictDeferred: true }),
        },
      ]
    : result;
}

// Older hubs appended the progress and message together without a message flag.
function conflictReturn(events: Event[], index: number) {
  const message = events[index]!;
  const previous = events[index - 1];
  return (
    message.reviewConflict === true ||
    (previous?.kind === "delivery.progress" &&
      previous.origin === "hub" &&
      previous.thread === message.thread &&
      previous.stage === "conflict" &&
      previous.seq + 1 === message.seq)
  );
}

// Worker and ledger locks are held, including when the base advances after a report.
export function returnWork(
  decision: Extract<ReviewDecision, { kind: "return" }>,
  events: Event[],
  view: ThreadView,
  config: ProjectConfig,
  record: SessionRecord | null,
  env: NodeJS.ProcessEnv,
  verifySeq?: number,
): NewEvent[] | string {
  const { conflict } = decision;
  const attempts = events.filter(
    (e, index) =>
      e.kind === "message" &&
      e.origin === "hub" &&
      e.thread === view.thread &&
      e.reviewReturn === true &&
      conflictReturn(events, index) === !!conflict,
  ).length;
  const stop = (reason: string) =>
    decision.reason +
    "\n" +
    reason +
    (conflict
      ? "。停止理由と取り込み先との差分を確認し、必要な対応を thread.send で伝えてください。"
      : "");
  if (attempts >= 2)
    return stop(conflict ? "衝突の自動展開は2回までです" : "通常の自動差し戻しは2回までです");
  if (view.autonomousWakes >= config.autonomy.coordinatorTurns)
    return stop("自律再開の上限に達しました");
  const next: NewEvent[] = [];
  if (conflict) {
    const issue =
      record && !record.cloud && !record.write
        ? decision.reason + "\n" + READ_ONLY_CONFLICT
        : stop("安全に展開できる条件がそろわず、衝突の自動展開を見送りました");
    if (
      !record ||
      !view.handle ||
      view.casmId !== record.casmId ||
      view.handedTo ||
      view.delivery?.stage === "conflict" ||
      (view.targetRef && view.targetRef !== "refs/heads/" + conflict.branch) ||
      view.tainted ||
      view.directTainted ||
      approvedDelivery(events, view.thread) ||
      verifyOf(events, view.thread)?.state === "running" ||
      reviewBranch(events, view.thread, config) !== conflict.branch
    )
      return issue;
    try {
      if (!expandConflict(conflict, record, env)) return issue;
    } catch {
      return issue;
    }
    next.push({
      kind: "delivery.progress",
      origin: "hub",
      thread: view.thread,
      stage: "conflict",
      head: conflict.tree.head,
      base: conflict.base,
    });
  }
  return [
    ...next,
    {
      kind: "message",
      origin: "hub",
      thread: view.thread,
      from: "hub",
      reviewReturn: true,
      ...(conflict && { reviewConflict: true }),
      casmId: view.casmId,
      turn: view.turns,
      // The check this return rests on, so the same result never returns the thread twice.
      ...(verifySeq !== undefined && { verifySeq }),
      text: conflict
        ? "デフォルトブランチとの衝突を worktree に展開しました。\n" + decision.reason
        : decision.reason,
      tainted: view.tainted,
    },
  ];
}
