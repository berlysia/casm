// Read models for the Hub's scheduling decisions and the project diagnostics endpoint.
import { configDirectory, isMissing, keyedLockHeld } from "../state.ts";
import { compacting } from "./compact.ts";
import { approvedDelivery, pendingApprovals } from "./delivery-state.ts";
import {
  isThreadRequest,
  cardsOf,
  currentSession,
  deriveAll,
  dependencyIndex,
  isHumanInput,
  isBlocking,
  isOpen,
  isPersonMessage,
  isStallSignal,
  standsReady,
  visible,
  waitsForDelivery,
} from "./derive.ts";
import { hubRuntime } from "./runtime.ts";
import { COORD, listProjects, readConfig, readEvents } from "./store.ts";
import type { ProjectConfig } from "./store.ts";
import type { RecordLookup } from "./derive.ts";
import { failedTurnProblem, recordLookup } from "./thread.ts";
import type { Card, Event, ThreadView } from "./types.ts";
import { verifyKey, verifyOf, verifyWaitOf } from "./verify.ts";
import type {
  DiagnosticBlock,
  DiagnosticsResponse,
  PendingRequestItem,
  ThreadDiagnostic,
  UndeliveredCounts,
} from "./web/types.ts";

import { activeSlots, deliveryBatch, priorityOf, selectSlot, type Priority } from "./scheduler.ts";
import { rerouteWorktreeBlock, threadDisplay } from "./thread-state.ts";

type Hub = DiagnosticsResponse["hub"];

function full(hub: Hub, priority: Priority) {
  if (hub.slots) return selectSlot(hub.slots, priority) === null;
  return (
    priority !== "coordinator" && hub.maxConcurrent !== null && hub.activeCount >= hub.maxConcurrent
  );
}

function mayRecover(events: Event[]): boolean {
  const known = visible(events);
  const session = currentSession(known, COORD);
  if (!session) return false;
  if (
    session.kind !== "coordinator.renewed" ||
    session.origin !== "hub" ||
    session.reason !== "failed"
  )
    return true;
  // A new sweep (including after a hub restart) must not retry a failed first turn.
  return known.some(
    (e) =>
      e.kind === "turn.finished" &&
      e.thread === COORD &&
      e.casmId === session.casmId &&
      e.turn === 1 &&
      (e.status === "done" || e.status === "interrupted"),
  );
}

// Give the coordinator its correction turn. If the only input to that turn was the
// same rejection, keep it pending until another input arrives, even across restarts.
function repeatedFeedback(view: ThreadView, events: Event[]): boolean {
  const pending = view.undelivered;
  if (
    !pending.every(
      (e) =>
        e.kind === "protocol.rejected" &&
        e.feedback === true &&
        e.casmId === view.casmId &&
        e.turn === view.turns,
    )
  )
    return false;
  const received = new Set(
    events
      .filter(
        (e) =>
          e.kind === "delivered" &&
          e.thread === COORD &&
          e.casmId === view.casmId &&
          e.turn === view.turns,
      )
      .flatMap((e) => e.seqs as number[]),
  );
  if (!received.size) return false;
  const previous = events.filter((e) => received.has(e.seq));
  return (
    previous.length === received.size &&
    previous.every((e) => e.kind === "protocol.rejected" && e.feedback === true) &&
    pending.every((e) =>
      previous.some(
        (old) => old.action === e.action && old.target === e.target && old.reason === e.reason,
      ),
    )
  );
}

// Only "ready" resumes a session. "pause" asks the Hub to record a newly reached limit.
export function wakeDecision(
  view: ThreadView,
  compact: boolean,
  autonomyLimit: number,
  events: Event[],
) {
  const pending = view.undelivered;
  const failedWorker = view.state === "failed" && view.thread !== COORD;
  const lastTurn =
    failedWorker &&
    events.findLast(
      (e) => e.thread === view.thread && e.kind === "turn.finished" && e.casmId === view.casmId,
    );
  const retryTurn =
    lastTurn &&
    lastTurn.status === "failed" &&
    pending.some(
      (e) =>
        e.seq > lastTurn.seq && e.kind === "message" && (isPersonMessage(e) || e.from === COORD),
    ) &&
    !events.some((e) => e.kind === "thread.failed" && e.thread === view.thread);
  if (
    view.state === "done" ||
    view.state === "working" ||
    (view.state === "failed" &&
      !retryTurn &&
      (view.thread !== COORD || pending.length === 0 || !mayRecover(events))) ||
    view.state === "waiting"
  )
    return view.state;
  if (pending.length && approvedDelivery(events, view.thread)) return "delivering";
  const automatic =
    !retryTurn &&
    !pending.some(isHumanInput) &&
    !pending.some(
      (e) =>
        (e.kind === "report" && e.state === "done") ||
        (e.origin === "hub" && e.deliveryConflict === true),
    );
  if (view.thread === COORD) {
    if (view.state !== "failed" && compact && !pending.some((e) => e.interrupt === true))
      return "compacting";
    if (view.casmId === null && !pending.some(isPersonMessage)) return "coord_unstarted";
  }
  if (view.state === "paused" && automatic) return "paused";
  if (pending.length === 0) return "idle";
  if (view.thread === COORD && view.state === "idle" && repeatedFeedback(view, events))
    return "repeat";
  // Stall signals alone wake the coordinator without pushing it to the limit (stall.ts).
  if (automatic && view.autonomousWakes >= autonomyLimit && !pending.every(isStallSignal))
    return "pause";
  return "ready";
}

export function classifyUndelivered(events: Event[]): UndeliveredCounts {
  const counts = {
    total: events.length,
    human: 0,
    proxy: 0,
    report: 0,
    cardAnswer: 0,
    verify: 0,
    refused: 0,
    other: 0,
  };
  for (const event of events) {
    if (isPersonMessage(event)) counts[event.origin === "human" ? "human" : "proxy"]++;
    else if (event.kind === "report") counts.report++;
    else if (event.kind === "card.answered" || event.kind === "card.relayed") counts.cardAnswer++;
    else if (event.kind === "verify.finished" || event.kind === "verify.skipped") counts.verify++;
    else if (event.kind === "thread.refused") counts.refused++;
    else counts.other++;
  }
  return counts;
}

function deliveryHistory(events: Event[]) {
  // Key by both session and turn: a renewed coordinator starts its turn count at one again.
  const interrupted = new Set(
    events
      .filter((e) => e.kind === "turn.finished" && e.status === "interrupted")
      .map((e) => `${e.casmId}/${e.turn}`),
  );
  const deliveredAt: Record<string, string> = {};
  let lastDeliveredAt: string | null = null;
  for (const e of events) {
    if (e.kind !== "delivered" || interrupted.has(`${e.casmId}/${e.turn}`)) continue;
    lastDeliveredAt = e.at;
    for (const seq of e.seqs as number[]) deliveredAt[seq] = e.at;
  }
  return { deliveredAt, lastDeliveredAt };
}

export function wakeHistory(events: Event[], thread: string) {
  let wakeFailures = 0;
  let lastWakeError: string | null = null;
  for (const e of events) {
    if (e.thread !== thread) continue;
    if (e.kind === "delivered" || e.kind === "coordinator.renewed") {
      wakeFailures = 0;
      lastWakeError = null;
    } else if (e.kind === "wake.failed") {
      wakeFailures++;
      lastWakeError = typeof e.reason === "string" ? e.reason : null;
    }
  }
  return { wakeFailures, lastWakeError };
}

export function unhandledRequests(events: Event[]) {
  const handled = new Set<number>();
  for (const e of events) {
    if (e.kind === "thread.created" && typeof e.requestSeq === "number") handled.add(e.requestSeq);
    if (e.kind === "thread.refused" && typeof e.about === "number") handled.add(e.about);
  }
  const requests = events.filter((e) => isThreadRequest(e) && !handled.has(e.seq));
  const gates = new Map<number, Card>();
  if (requests.length) {
    for (const card of cardsOf(events).values()) {
      if (card.about !== null && card.origin === "hub" && card.withdrawn === null)
        for (const seq of card.spawnRequests ?? [card.about]) gates.set(seq, card);
    }
  }
  return requests.map((request) => {
    const card = gates.get(request.seq);
    return { request, card, cardId: card && isOpen(card) ? card.card : null };
  });
}

function sshBlock(command: string) {
  return {
    kind: "ssh_locked",
    action: "unlock_ssh",
    command,
    needsHuman: true,
    summary: "SSH 鍵の解錠を待っています",
    resolution: "端末で鍵を解錠すると自動で動き出します（画面での再操作は不要です）。",
  } as const;
}

function pendingRequests(events: Event[], hub: Hub, operations: string[]): PendingRequestItem[] {
  return unhandledRequests(events).map(({ request, cardId }) => {
    const item = {
      seq: request.seq,
      title: String(request.title),
      agent: String(request.agent),
      cardId,
    };
    if (!cardId && hub.running && hub.ssh?.locked && operations.includes("request:" + request.seq))
      return { ...item, reason: "ssh_locked", ...sshBlock(hub.ssh.command) };
    const reason = cardId
      ? "approval_card"
      : !hub.running
        ? "hub_stopped"
        : full(hub, "work")
          ? "concurrency_full"
          : "pending_sweep";
    return { ...item, reason };
  });
}

export function waitingDependencies(
  view: ThreadView,
  byThread: Map<string, ThreadView>,
  events: Event[] = [],
) {
  return view.after.flatMap((id) => {
    const dep = byThread.get(id);
    return dep && dep.state !== "done" && (waitsForDelivery(view, dep) || !standsReady(events, dep))
      ? [dep]
      : [];
  });
}

export function verifyCandidate(view: ThreadView, events: Event[]) {
  if (view.unchanged) return false;
  if (
    view.thread === COORD ||
    view.casmId === null ||
    view.delivery?.stage === "conflict" ||
    ["working", "waiting", "done", "failed"].includes(view.state)
  )
    return false;
  return (
    view.state === "review_ready" ||
    events.findLast((e) => e.thread === view.thread && e.kind === "delivery.progress")?.stage ===
      "review"
  );
}

type ThreadContext = {
  config: ProjectConfig;
  operations: string[];
  lookup: RecordLookup | undefined;
  hub: Hub;
  compact: boolean;
  events: Event[];
  byThread: Map<string, ThreadView>;
  requests: PendingRequestItem[];
};

function blockFor(
  view: ThreadView,
  detail: Omit<ThreadDiagnostic, "block">,
  context: ThreadContext,
): DiagnosticBlock | null {
  const { config, hub, compact, byThread, requests } = context;
  const coord = view.thread === COORD;
  const wake = wakeDecision(view, compact, config.autonomy.coordinatorTurns, context.events);
  if (wake === "done") return null;
  if (!hub.running)
    return {
      kind: "hub_stopped",
      needsHuman: true,
      action: "start_hub",
      command: "casm hub run",
      summary: "Hub が停止しています",
      resolution: "端末で casm hub run を実行してください。",
    };
  if (config.archivedAt !== undefined)
    return {
      kind: "project_archived",
      needsHuman: true,
      action: "unarchive_project",
      summary: "プロジェクトはアーカイブされています",
      resolution: "プロジェクト管理からアーカイブを解除してください。",
    };
  if (
    hub.ssh?.locked &&
    (context.operations.includes(view.thread) ||
      (coord &&
        (context.operations.includes("checkout") ||
          requests.some((r) => r.reason === "ssh_locked"))))
  )
    return sshBlock(hub.ssh.command);
  if (wake === "failed") {
    const failure = { kind: "failed" as const, needsHuman: true, error: view.reason };
    if (
      !coord &&
      context.lookup &&
      view.casmId &&
      !failedTurnProblem(context.events, view, context.lookup(view.casmId))
    )
      return {
        ...failure,
        action: "send_to_resume",
        summary: "スレッドのターンに失敗しました",
        resolution: "メッセージを送ると同じセッションで再開します。",
      };
    return coord
      ? {
          ...failure,
          action: "renew_coord",
          command: `casm coordinator renew ${config.name}`,
          summary: "調整役の実行に失敗しました",
          resolution: "失敗理由を確認し、端末で調整役のセッションを更新してください。",
        }
      : {
          ...failure,
          action: "close_or_redo",
          summary: "スレッドの実行に失敗しました",
          resolution: "失敗理由を確認し、スレッドを閉じるか依頼をやり直してください。",
        };
  }
  if (wake === "delivering")
    return {
      kind: "working",
      needsHuman: false,
      action: "wait",
      summary: "Hub が承認済みの納品を進めています",
      resolution: "納品結果が届くまでお待ちください。",
    };
  if (wake === "working")
    return {
      kind: "working",
      needsHuman: false,
      action: coord ? "interrupt_coord" : "wait",
      summary: "ターンを実行中です",
      resolution: coord
        ? "終了を待つか、急ぐ場合は調整役を中断してください。"
        : "送った指示は実行中のターンへ届きます（Claude・Codex は次のツール実行の後、agy・OpenCode はターンを中断して）。",
    };
  if (wake === "compacting")
    return {
      kind: "compacting",
      needsHuman: false,
      action: "interrupt_coord",
      summary: "調整役のセッションを引き継いでいます",
      resolution: "引き継ぎを待つか、急ぐ場合は調整役に割り込んでください。",
    };
  const card = view.cards.find(isBlocking);
  if (card)
    return {
      kind: "blocked_card",
      needsHuman: true,
      action: "answer_card",
      cardId: card.card,
      summary: "カードの回答を待っています",
      resolution: "カードを開いて選択肢を選んでください。",
    };
  if (wake === "waiting") {
    const worktree = rerouteWorktreeBlock(view, byThread.values());
    if (worktree) return worktree;
    const deps = waitingDependencies(view, byThread, context.events);
    if (deps.length) {
      const failed = deps.find((dep) => dep.state === "failed");
      const attention = deps.filter((dep) => {
        const decision = wakeDecision(dep, false, config.autonomy.coordinatorTurns, context.events);
        return dep.cards.some(isBlocking) || decision === "paused" || decision === "pause";
      });
      return {
        kind: "waiting_after",
        needsHuman: false,
        action: "open_dependency",
        dependencies: deps.map(({ thread, title, state }) => ({ thread, title, state })),
        summary: "先行スレッドの完了を待っています",
        resolution: failed
          ? `先行スレッド（${failed.thread}）の失敗理由を確認してください。次の巡回でこのスレッドにも失敗が記録されます。`
          : attention.length
            ? `先行スレッド（${attention.map((d) => d.thread).join("、")}）を開いて対応状況を確認してください。`
            : view.waitDelivery
              ? deps.some((dep) => dep.unchanged && !dep.unchanged.report)
                ? "移送元の担当が変更なしの結果報告をそろえると起動します。"
                : "元のブランチが取り込まれると自動で起動します。"
              : "先行スレッドがレビュー待ちか完了になると自動で起動します。",
      };
    }
  }
  if (wake === "repeat")
    return {
      kind: "paused",
      needsHuman: true,
      action: "send_to_resume",
      summary: "調整役の指示が同じ理由で再び拒否されました",
      resolution:
        "同じ拒否だけでの再試行を止めました。新しい報告が届くか、調整役にメッセージを送ると再開します。",
    };
  if (wake === "paused" || wake === "pause")
    return {
      kind: "paused",
      needsHuman: true,
      action: "send_to_resume",
      summary: "自律再開の上限に達しました",
      resolution: "メッセージを送ると再開します。",
    };
  if (wake === "coord_unstarted")
    return {
      kind: "coord_unstarted",
      needsHuman: true,
      action: "send_to_resume",
      summary: "調整役が最初の依頼を待っています",
      resolution: "調整役に依頼を送ってください。",
    };
  if (
    (wake === "ready" || wake === "waiting") &&
    full(
      hub,
      wake === "waiting" ? "work" : priorityOf(view.thread, deliveryBatch(view.undelivered)),
    )
  )
    return {
      kind: "concurrency_full",
      needsHuman: false,
      action: "wait",
      summary: "同時実行数の上限に達しています",
      resolution: coord
        ? "調整役の枠が空くと、Hub が処理を進めます。"
        : "実行中のワーカーが終了して枠が空くと、Hub が処理を進めます。",
    };
  if (detail.wakeFailures && detail.undelivered.total)
    return {
      kind: "wake_retrying",
      needsHuman: false,
      action: "wait",
      error: detail.lastWakeError,
      summary: "Hub が配達を再試行します",
      resolution: "次の巡回をお待ちください。",
    };
  if (detail.verifyState === "running" && verifyCandidate(view, context.events))
    return {
      kind: "verify_running",
      needsHuman: false,
      action: "wait",
      summary: "スレッドの変更を検証中です",
      resolution: "検証結果が届くまでお待ちください。",
    };
  if (
    detail.verifyState !== "running" &&
    verifyWaitOf(context.events, view.thread) &&
    verifyCandidate(view, context.events)
  )
    return {
      kind: "verify_waiting",
      needsHuman: false,
      action: "wait",
      summary: "ほかの検査が終わるまで、この検査の開始を待っています",
      resolution: "ホスト全体で検査と撮影は同時に 1 件です。順番が来ると Hub が始めます。",
    };
  if (coord && wake !== "ready" && requests.length)
    return {
      kind: "pending_request",
      needsHuman: false,
      action: "wait",
      summary: "未処理の起票依頼があります",
      resolution: "起動条件がそろうと Hub が起票依頼を処理します。",
    };
  if (coord && wake === "ready" && view.state === "failed")
    return {
      kind: "ready_soon",
      needsHuman: false,
      action: "wait",
      summary: "調整役の自動復旧を待っています",
      resolution: "次の巡回で Hub が調整役を更新し、未配達の入力を渡します。",
    };
  if (wake === "ready" || wake === "waiting")
    return {
      kind: "ready_soon",
      needsHuman: false,
      action: "wait",
      summary: wake === "waiting" ? "先行スレッドの条件がそろいました" : "未配達の入力があります",
      resolution:
        wake === "waiting"
          ? "次の巡回で Hub がスレッドを起動します。"
          : "次の巡回で Hub が配達します。",
    };
  return null;
}

export function diagnoseProject(
  config: ProjectConfig,
  events: Event[],
  list: ThreadView[],
  hub: Hub,
  operations: string[] = [],
  lookup?: RecordLookup,
): DiagnosticsResponse {
  const ledger = visible(events);
  const byThread = dependencyIndex(list);
  const coord = byThread.get(COORD)!;
  const compact = compacting(events) !== null;
  const requests = pendingRequests(ledger, hub, operations);
  const context = { config, operations, lookup, hub, compact, byThread, requests, events };
  const diagnose = (view: ThreadView): ThreadDiagnostic => {
    const mine = ledger.filter((e) => e.thread === view.thread);
    const detail = {
      thread: view.thread,
      undelivered: classifyUndelivered(view.undelivered),
      verifyState: verifyOf(events, view.thread)?.state ?? null,
      ...wakeHistory(mine, view.thread),
      ...deliveryHistory(mine),
    };
    const block = blockFor(view, detail, context);
    return {
      ...detail,
      block,
      display: threadDisplay(
        view,
        block,
        !!view.undelivered.length && !!approvedDelivery(events, view.thread),
      ),
    };
  };
  return {
    hub,
    coordinator: {
      ...diagnose(coord),
      compacting: compact,
      autonomousWakes: coord.autonomousWakes,
      autonomyLimit: config.autonomy.coordinatorTurns,
      pendingRequests: requests,
    },
    threads: Object.fromEntries(
      list.filter((v) => v.thread !== COORD).map((v) => [v.thread, diagnose(v)]),
    ),
  };
}

export function projectDiagnostics(
  dir: string,
  project: string,
  events = readEvents(dir, project),
  views?: ThreadView[],
): DiagnosticsResponse {
  const config = readConfig(dir, project);
  const lookup = recordLookup(dir);
  const list = views ?? deriveAll(events, lookup);
  const runtime = hubRuntime(dir);
  const titles = new Map([[project, new Map(list.map((v) => [v.thread, v.title]))]]);
  const { slots, workers } = activeSlots(
    dir,
    runtime
      ? {
          ...runtime,
          maxHuman: runtime.maxHuman ?? 0,
        }
      : {},
  );
  const activeWorkers = workers.map((worker) => {
    if (!titles.has(worker.project)) {
      let ledger: Event[] = [];
      try {
        ledger = visible(readEvents(dir, worker.project));
      } catch (error) {
        // A worker can finish and its project can be removed after the slot snapshot.
        if (
          !isMissing(error as NodeJS.ErrnoException) &&
          listProjects(dir, "all").includes(worker.project)
        )
          throw error;
      }
      titles.set(
        worker.project,
        new Map(
          ledger
            .filter((e) => e.kind === "thread.created")
            .map((e) => [e.thread!, String(e.title ?? e.thread)]),
        ),
      );
    }
    const title = titles.get(worker.project)?.get(worker.thread) ?? worker.thread;
    return { ...worker, title };
  });
  const diagnostics = diagnoseProject(
    config,
    events,
    list,
    {
      ssh: runtime?.sshWait?.state ?? null,
      running: runtime !== null || keyedLockHeld(dir, "casm-hub"),
      maxConcurrent: runtime?.maxConcurrent ?? null,
      slots,
      activeCount: activeWorkers.length,
      activeWorkers,
    },
    runtime?.sshWait && Object.hasOwn(runtime.sshWait.operations, project)
      ? runtime.sshWait.operations[project]
      : [],
    lookup,
  );
  const release = config.release;
  const receipt =
    release &&
    events.findLast(
      (e) =>
        e.kind === "delivery.progress" &&
        e.origin === "hub" &&
        e.stage === "merged" &&
        typeof e.remoteId === "string" &&
        e.into === release.integration,
    );
  const about =
    release &&
    receipt &&
    ["release", release.integration, release.verified, receipt.remoteId].join(":");
  const check = about && events.findLast((e) => e.kind === "verify.started" && e.about === about);
  return {
    ...diagnostics,
    roots: { state: dir, config: configDirectory() },
    originChange: {
      cleanup: list.filter((view) => view.delivery?.stage === "cleanup").length,
      undeliveredCloud: list.filter(
        (view) => view.agent === "claude-cloud" && view.state !== "done",
      ).length,
      releasePending: !!(
        release &&
        receipt &&
        (!check ||
          check.commit !== receipt.commit ||
          check.commandKey !== verifyKey(release.verify) ||
          !events.some((e) => e.releaseCheck === check.seq))
      ),
      pendingApprovals: pendingApprovals(events).size,
    },
  };
}
