import type { SessionRecord } from "../state.ts";
import { suspended } from "./resolution.ts";
import { hasOrigin, repoGit } from "./git.ts";
import { DELIVERY_STAGES as stages } from "./thread-state.ts";
import { isDirectTaintReason } from "./taint-basis.ts";
import type { DeliveryStatus, Event, ThreadState, ThreadView } from "./types.ts";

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
  // A stop for reading outside ends when the person lifts the marks afterwards. A mark that comes
  // back is caught again by automaticBlock, which reads only the records after the clearance.
  if (
    isDirectTaintReason(block.reason) &&
    events.some(
      (e) =>
        e.kind === "taint.cleared" &&
        e.origin === "human" &&
        e.thread === block.thread &&
        e.seq > block.seq,
    )
  )
    return true;
  const turn = events.findLast((e) => e.thread === block.thread && e.kind === "turn.finished");
  return ready && !!turn && turn.seq > block.seq && turn.status === "done";
}
export function breaksSync(e: Event) {
  return (
    ["thread.target", "thread.base", "turn.finished"].includes(e.kind) ||
    (e.kind === "delivery.progress" &&
      (e.invalidated === true ||
        e.mechanicalSync === false ||
        ["conflict", "stopped", "integrated"].includes(String(e.stage))))
  );
}

// Replay only hub receipts. The read model must never run git.
export function reviewChains(events: Event[], quiet?: Set<number>) {
  const chains = new Map<
    string,
    { review: Event; head: string; previous: string[]; failed?: boolean }
  >();
  const checks = new Map<number, unknown>();
  for (const e of events) {
    if (e.kind === "verify.started") checks.set(e.seq, e.commit);
    const verification = e.kind === "verify.finished" || e.kind === "verify.skipped";
    const id = verification ? e.about : e.thread;
    if (typeof id !== "string") continue;
    if (
      e.kind === "thread.reviewed" &&
      e.from === "coord" &&
      typeof e.head === "string" &&
      typeof e.checks === "string"
    ) {
      chains.set(id, { review: e, head: e.head, previous: [] });
      continue;
    }
    const chain = chains.get(id);
    if (!chain) continue;
    if (breaksSync(e)) chains.delete(id);
    else if (e.kind === "delivery.progress" && e.origin === "hub" && e.mechanicalSync === true) {
      if (
        chain.failed ||
        chain.head !== e.syncedFrom ||
        typeof e.syncedHead !== "string" ||
        chain.previous.length >= 32
      ) {
        chains.delete(id);
        continue;
      }
      chain.previous.push(chain.head);
      chain.head = e.syncedHead;
      if (e.stage === "review" && !e.reason) quiet?.add(e.seq);
    } else if (
      verification &&
      chain.previous.length &&
      chain.head === (e.kind === "verify.finished" ? checks.get(Number(e.started)) : e.commit)
    ) {
      const failed = e.kind === "verify.finished" && e.ok !== true;
      if (!failed && !chain.failed) quiet?.add(e.seq);
      chain.failed = failed;
    }
  }
  return chains;
}

export function deliveryState(
  mine: Event[],
  record: SessionRecord | null,
  state: ThreadState,
  pending = true,
  events = mine,
): DeliveryStatus | undefined {
  const delivery = stageOf(mine, record, state, pending);
  if (!delivery) return;
  const head = record?.worktree?.head ?? record?.cloud?.head;
  if (head) delivery.head = head;
  if (delivery.stage === "review" && suspended(mine, mine[0]?.thread ?? ""))
    delivery.resolutionPending = true;
  const last = mine.findLast((e) => e.kind === "thread.reviewed" && e.from === "coord");
  // A break only prevents carrying a review to another commit.
  if (head && last?.head === head && typeof last.checks === "string") {
    delivery.review = { head, at: last.at, checks: last.checks };
    return delivery;
  }
  const thread = last?.thread;
  const chain =
    thread && head
      ? reviewChains(events.filter((e) => e.thread === thread || e.about === thread)).get(thread)
      : undefined;
  if (chain?.failed && chain.head === head && delivery.stage === "review" && !delivery.reason)
    return {
      ...status("review", "取り込み後のホスト検査に失敗しました"),
      head: chain.head,
      // A retry still belongs to this sync, so its result need not wait for a new worker report.
      syncedHeads: chain.previous,
    };
  if (head && chain?.head === head && chain.previous.length && !chain.failed && !pending) {
    delivery.syncedHeads = chain.previous;
    delivery.review = {
      head,
      at: chain.review.at,
      checks: String(chain.review.checks),
      originalHead: chain.previous[0]!,
    };
  } else if (delivery.stage === "review" && !delivery.reason) {
    delivery.owner = "調整役";
    delivery.label = last ? "未納品（再確認待ち）" : "未納品（調整役の確認待ち）";
    delivery.next = "最新の作業結果を確認する";
    if (last) delivery.recheck = recheckReason(mine, last.seq);
  }
  return delivery;
}

// What moved the branch away from the reviewed head, in the person's words. Read from the
// receipts only, like the rest of the read model.
export function recheckReason(mine: Event[], after: number): string {
  const later = mine.filter((e) => e.seq > after);
  // The worker's own report after a sync is a consequence; name the sync that started it.
  const progress = (test: (e: Event) => boolean) =>
    later.some((e) => e.kind === "delivery.progress" && test(e));
  const updating = later.findLast((e) => e.kind === "delivery.progress" && e.stage === "updating");
  const branch = String(
    (updating?.plan as { defaultBranch?: unknown } | undefined)?.defaultBranch ?? "デフォルトブランチ",
  );
  const cause = later.findLast(breaksSync);
  const why = progress((e) => e.invalidated === true)
    ? "取り込みで承認した変更と違いが出たため"
    : progress((e) => e.stage === "conflict")
      ? branch + " との衝突を解消したため"
      : progress((e) => e.mechanicalSync === false)
        ? branch + " を取り込んだため"
        : cause?.kind === "thread.target" || cause?.kind === "thread.base"
          ? "納品先が変わったため"
          : "作業ブランチが更新されたため";
  // The coordinator may also send it back, so the outlook promises no approval.
  return why + "、調整役が確認中です。" + recheckOutlook;
}
export const recheckOutlook = "調整役の確認が終わると、承認できるかが決まります";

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
