import type { SessionRecord } from "../state.ts";
import { hasOrigin, repoGit } from "./git.ts";
import type { DeliveryStatus, Event, ThreadState, ThreadView } from "./types.ts";

const stages = {
  work: ["レビュー前", "作業と検査を終える", "スレッド"],
  review: ["承認待ち", "納品案を確認する", "人"],
  pushed: ["PR 待ち", "PR を作成または再利用する", "hub"],
  pr: ["チェック待ち", "必須チェックとレビューを確認する", "hub"],
  checks: ["チェック待ち", "必須チェックとレビューを待つ", "hub"],
  updating: ["既定の枝を取り込み中", "取り込み後に再検査する", "hub"],
  conflict: ["衝突解消中", "衝突を解消してテストする", "スレッド"],
  merging: ["マージ待ち", "既定の枝への到達を確認する", "hub"],
  merged: ["削除待ち", "到達を確認して枝と worktree を削除する", "hub"],
  worktreeRemoved: ["削除待ち", "残った枝を削除する", "hub"],
  localRemoved: ["削除待ち", "リモート枝を削除する", "hub"],
  remoteRemoved: ["削除待ち", "納品完了を記録する", "hub"],
  cleanup: ["削除待ち", "変更された枝と残った worktree を確認する", "人"],
  integrated: ["中間統合済み", "既定の枝への納品案を確認する", "人"],
  stopped: ["要確認", "停止理由を確認して納品案を見直す", "人"],
  retained: ["失敗後の変更を保留", "残った変更の扱いを確認する", "調整役"],
  legacy: ["要確認", "過去の採用結果と既定の枝への到達・後始末を確認する", "調整役"],
} as const;
function status(stage: keyof typeof stages, reason?: unknown): DeliveryStatus {
  const [label, next, owner] = stages[stage];
  return {
    stage,
    label: "未納品（" + label + "）",
    next,
    owner,
    reason: typeof reason === "string" ? reason : null,
  };
}
export function preparationWait(events: Event[], thread?: string) {
  const last = events.findLast(
    (e) =>
      (thread === undefined || e.thread === thread) &&
      ["delivery.prepare", "delivery.progress", "delivery.approved", "thread.closed"].includes(
        e.kind,
      ),
  );
  return last?.kind === "delivery.prepare" && last.waiting === true ? last : null;
}
export const pendingInputReason = "未配達の入力があります";
export function clearedDeliveryBlock(
  events: Event[],
  block: Event,
  pending: boolean,
  ready = true,
) {
  if (block.reason === pendingInputReason && !pending) return true;
  const turn = events.findLast((e) => e.thread === block.thread && e.kind === "turn.finished");
  return ready && !!turn && turn.seq > block.seq && turn.status === "done";
}
export function deliveryState(
  mine: Event[],
  record: SessionRecord | null,
  state: ThreadState,
  pending = true,
): DeliveryStatus | undefined {
  const delivery = stageOf(mine, record, state, pending);
  if (!delivery) return;
  const head = record?.worktree?.head ?? record?.cloud?.head;
  if (head) delivery.head = head;
  const last = mine.findLast((e) => e.kind === "thread.reviewed" && e.from === "coord");
  if (head && last?.head === head && typeof last.checks === "string") {
    delivery.review = { head, at: last.at, checks: last.checks };
  } else if (delivery.stage === "review" && !delivery.reason) {
    delivery.owner = "調整役";
    delivery.label = last ? "未納品（再確認待ち）" : "未納品（調整役の確認待ち）";
    delivery.next = "最新の作業結果を確認する";
  }
  return delivery;
}

function stageOf(
  mine: Event[],
  record: SessionRecord | null,
  state: ThreadState,
  pending: boolean,
) {
  const waiting = preparationWait(mine);
  if (waiting) return status("review", waiting.reason);
  const last = mine.findLast((e) =>
    ["delivery.approved", "delivery.progress", "thread.closed"].includes(e.kind),
  );
  if (last?.kind === "thread.closed") {
    if (last.from === "coord" && last.retained) return status("retained", last.retained);
    if (
      last.verdict !== "adopted" ||
      (last.cleaned === true && last.pushed === true && last.merged)
    )
      return;
    if (record?.mode === "read-only") return;
    const audit = mine.findLast((e) => e.kind === "delivery.audit" && e.seq > last.seq);
    if (audit?.complete === true) return;
    return status("legacy", audit?.reason);
  }
  if (last?.kind === "delivery.approved")
    return status(
      (last.plan as { route?: string } | undefined)?.route === "direct" ? "merging" : "pushed",
    );
  if (last?.kind === "delivery.progress" && Object.hasOwn(stages, String(last.stage))) {
    if (
      (last.stage === "stopped" || (last.stage === "review" && last.reason)) &&
      clearedDeliveryBlock(mine, last, pending, state === "review_ready")
    )
      return status("review");
    if (
      last.stage === "conflict" &&
      record?.worktree &&
      !record.worktree.error &&
      record.worktree.head !== last.head &&
      state === "review_ready" &&
      mine.some((e) => e.seq > last.seq && e.kind === "turn.finished")
    )
      return status("review");
    return status(last.stage as keyof typeof stages, last.reason);
  }
  if (record?.worktree || record?.cloud?.branch)
    return status(
      ["working", "waiting", "blocked", "failed", "paused"].includes(state) ? "work" : "review",
    );
}

// Use locally observed Git refs for the inbox. Reading the window never contacts a remote.
export function cloneOutstanding(repo: string, fallback: string): string | undefined {
  const current = repoGit(repo, ["symbolic-ref", "-q", "--short", "HEAD"]).stdout?.trim();
  if (!current) return;
  const remote = hasOrigin(repo);
  const symbolic = remote
    ? repoGit(repo, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]).stdout?.trim()
    : "";
  const base = symbolic?.replace(/^refs\/remotes\/origin\//, "") || fallback;
  if (base === current) return;
  const into = (remote ? "refs/remotes/origin/" : "refs/heads/") + base;
  const count = repoGit(repo, ["rev-list", "--count", into + "..HEAD"]);
  if (count.status === 0 && Number(count.stdout) > 0)
    return (
      "作業 clone の " +
      current +
      " に " +
      base +
      " へ未納品のコミット " +
      count.stdout.trim() +
      " 件（調整役が確認）"
    );
}
export function outstandingLines(views: ThreadView[]): string[] {
  return views.flatMap((v) => {
    if (v.cloneOutstanding) return [v.cloneOutstanding];
    const d = v.delivery;
    return d
      ? [
          v.thread +
            " " +
            v.title +
            "　" +
            d.label +
            "　" +
            d.owner +
            "が" +
            d.next +
            (d.reason ? "　" + d.reason : ""),
        ]
      : [];
  });
}

function releasesApproval(e: Event): boolean {
  return (
    e.kind === "thread.closed" ||
    (e.kind === "delivery.progress" &&
      ["conflict", "review", "integrated", "stopped"].includes(String(e.stage)))
  );
}

export function approvedDelivery(events: Event[], thread: string): Event | undefined {
  const last = events.findLast(
    (e) => e.thread === thread && (e.kind === "delivery.approved" || releasesApproval(e)),
  );
  return last?.kind === "delivery.approved" ? last : undefined;
}

// Insertion order is receipt order, including after a request expires and is signed again.
export function pendingApprovals(events: Event[]): Map<string, Event> {
  const pending = new Map<string, Event>();
  for (const event of events) {
    if (!event.thread) continue;
    if (event.kind === "delivery.approved") pending.set(event.thread, event);
    else if (releasesApproval(event)) pending.delete(event.thread);
  }
  return pending;
}
