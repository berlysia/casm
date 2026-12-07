// Read models for the Hub's scheduling decisions and the project diagnostics endpoint.
import { isMissing, keyedLockHeld, listRecords, processMatches } from "../state.ts";
import { compacting } from "./compact.ts";
import { cardsOf, deriveAll, isHumanInput, isOpen, isPersonMessage, visible } from "./derive.ts";
import { hubRuntime } from "./runtime.ts";
import { COORD, listProjects, readConfig, readEvents } from "./store.ts";
import type { ProjectConfig } from "./store.ts";
import { recordLookup } from "./thread.ts";
import type { Event, ThreadView } from "./types.ts";
import { verifyOf } from "./verify.ts";
import type {
  DiagnosticBlock,
  DiagnosticsResponse,
  PendingRequestItem,
  ThreadDiagnostic,
  UndeliveredCounts,
} from "./web/types.ts";

type Hub = DiagnosticsResponse["hub"];

export function activeWorkerSlots(dir: string) {
  return listRecords(dir).flatMap((record) => {
    if (
      !record.project ||
      record.status !== "running" ||
      !processMatches(record.pid, record.processStart)
    )
      return [];
    return [
      {
        project: record.project.name,
        thread: record.project.thread,
        agent: record.agent,
        casmId: record.casmId,
      },
    ];
  });
}
export function slotsFull(activeCount: number, maxConcurrent: number | null): boolean {
  return maxConcurrent !== null && activeCount >= maxConcurrent;
}

// Only "ready" resumes a session. "pause" asks the Hub to record a newly reached limit.
export function wakeDecision(view: ThreadView, compact: boolean, autonomyLimit: number) {
  const pending = view.undelivered;
  if (
    view.state === "done" ||
    view.state === "working" ||
    view.state === "failed" ||
    view.state === "waiting"
  )
    return view.state;
  const automatic =
    !pending.some(isHumanInput) && !pending.some((e) => e.kind === "report" && e.state === "done");
  if (view.thread === COORD) {
    if (compact && !pending.some((e) => e.interrupt === true)) return "compacting";
    if (view.casmId === null && !pending.some(isPersonMessage)) return "coord_unstarted";
  }
  if (view.state === "paused" && automatic) return "paused";
  if (pending.length === 0) return "idle";
  if (automatic && view.autonomousWakes >= autonomyLimit) return "pause";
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
    else if (event.kind === "card.answered") counts.cardAnswer++;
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
  const requests = events.filter((e) => e.kind === "thread.requested" && !handled.has(e.seq));
  const gates = new Map<number, string>();
  if (requests.some((request) => request.tainted === true)) {
    for (const card of cardsOf(events).values()) {
      if (card.about !== null && card.origin === "hub" && isOpen(card))
        gates.set(card.about, card.card);
    }
  }
  return requests.map((request) => ({
    request,
    cardId: request.tainted === true ? (gates.get(request.seq) ?? null) : null,
  }));
}

function pendingRequests(events: Event[], hub: Hub): PendingRequestItem[] {
  return unhandledRequests(events).map(({ request, cardId }) => {
    const reason = cardId
      ? "approval_card"
      : !hub.running
        ? "hub_stopped"
        : slotsFull(hub.activeCount, hub.maxConcurrent)
          ? "concurrency_full"
          : "pending_sweep";
    return {
      seq: request.seq,
      title: String(request.title),
      agent: String(request.agent),
      cardId,
      reason,
    };
  });
}

export function waitingDependencies(view: ThreadView, byThread: Map<string, ThreadView>) {
  return view.after.flatMap((id) => {
    const dep = byThread.get(id);
    return dep && dep.state !== "done" && dep.state !== "review_ready" ? [dep] : [];
  });
}

export function verifyCandidate(view: ThreadView) {
  return view.thread !== COORD && view.state === "review_ready" && view.casmId !== null;
}

type ThreadContext = {
  config: ProjectConfig;
  hub: Hub;
  compact: boolean;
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
  const wake = wakeDecision(view, compact, config.autonomy.coordinatorTurns);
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
  if (wake === "failed") {
    const failure = { kind: "failed" as const, needsHuman: true, error: view.reason };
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
  if (wake === "working")
    return {
      kind: "working",
      needsHuman: false,
      action: coord ? "interrupt_coord" : "wait",
      summary: "ターンを実行中です",
      resolution: coord
        ? "終了を待つか、急ぐ場合は調整役を中断してください。"
        : "実行中のターンが終わるまでお待ちください。",
    };
  if (wake === "compacting")
    return {
      kind: "compacting",
      needsHuman: false,
      action: "interrupt_coord",
      summary: "調整役のセッションを引き継いでいます",
      resolution: "引き継ぎを待つか、急ぐ場合は調整役に割り込んでください。",
    };
  const card = view.cards.find(isOpen);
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
    const deps = waitingDependencies(view, byThread);
    if (deps.length) {
      const failed = deps.find((dep) => dep.state === "failed");
      const attention = deps.filter((dep) => {
        const decision = wakeDecision(dep, false, config.autonomy.coordinatorTurns);
        return dep.cards.some(isOpen) || decision === "paused" || decision === "pause";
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
            : "先行スレッドがレビュー待ちか完了になると自動で起動します。",
      };
    }
  }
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
    (wake === "ready" || wake === "waiting" || (coord && requests.length > 0)) &&
    slotsFull(hub.activeCount, hub.maxConcurrent)
  )
    return {
      kind: "concurrency_full",
      needsHuman: false,
      action: "wait",
      summary: "同時実行数の上限に達しています",
      resolution: "実行中のワーカーが終了して枠が空くと、Hub が処理を進めます。",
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
  if (verifyCandidate(view) && detail.verifyState === "running")
    return {
      kind: "verify_running",
      needsHuman: false,
      action: "wait",
      summary: "スレッドの変更を検証中です",
      resolution: "検証結果が届くまでお待ちください。",
    };
  if (coord && requests.length)
    return {
      kind: "pending_request",
      needsHuman: false,
      action: "wait",
      summary: "未処理の起票依頼があります",
      resolution: "次の巡回で Hub が依頼を処理します。",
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
): DiagnosticsResponse {
  const ledger = visible(events);
  const byThread = new Map(list.map((view) => [view.thread, view]));
  const coord = byThread.get(COORD)!;
  const compact = compacting(events) !== null;
  const requests = pendingRequests(ledger, hub);
  const context = { config, hub, compact, byThread, requests };
  const diagnose = (view: ThreadView): ThreadDiagnostic => {
    const mine = ledger.filter((e) => e.thread === view.thread);
    const detail = {
      thread: view.thread,
      undelivered: classifyUndelivered(view.undelivered),
      verifyState: verifyOf(events, view.thread)?.state ?? null,
      ...wakeHistory(mine, view.thread),
      ...deliveryHistory(mine),
    };
    return { ...detail, block: blockFor(view, detail, context) };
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

export function projectDiagnostics(dir: string, project: string): DiagnosticsResponse {
  const config = readConfig(dir, project);
  const events = readEvents(dir, project);
  const list = deriveAll(events, recordLookup(dir));
  const runtime = hubRuntime(dir);
  const titles = new Map([[project, new Map(list.map((v) => [v.thread, v.title]))]]);
  const activeWorkers = activeWorkerSlots(dir).map((worker) => {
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
    const title =
      titles.get(worker.project)?.get(worker.thread) ??
      (worker.thread === COORD ? "調整役" : worker.thread);
    return { ...worker, title };
  });
  return diagnoseProject(config, events, list, {
    running: runtime !== null || keyedLockHeld(dir, "casm-hub"),
    maxConcurrent: runtime?.maxConcurrent ?? null,
    activeCount: activeWorkers.length,
    activeWorkers,
  });
}
