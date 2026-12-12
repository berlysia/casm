import type { ThreadView } from "../../../types.ts";
import type {
  DiagnosticBlock,
  DiagnosticsResponse,
  InboxResponse,
  ThreadDiagnostic,
  ThreadDisplay,
  ThreadResponse,
  UndeliveredCounts,
} from "../../types.ts";
import { openCardsOf } from "./cards.ts";
import { displayLabel } from "./status.ts";

export type DeliveryDiagnostic = Pick<
  ThreadDiagnostic,
  "block" | "undelivered" | "verifyState" | "deliveredAt"
> & { display: ThreadDisplay };

export const queueLabels = {
  human: "あなたの発言",
  proxy: "代理送信",
  report: "スレッド報告",
  cardAnswer: "質問回答",
  verify: "確認結果",
  refused: "手配見送り",
  other: "その他",
} as const;

const reasons = {
  ssh_locked: "SSH 鍵の解錠待ち",
  hub_stopped: "Hub 停止中",
  project_archived: "アーカイブ済み",
  failed: "実行失敗",
  working: "作業中",
  compacting: "引き継ぎ中",
  blocked_card: "質問の回答待ち",
  waiting_after: "先行スレッド待ち",
  paused: "一時停止中",
  coord_unstarted: "最初の依頼待ち",
  wake_retrying: "配達を再試行中",
  concurrency_full: "同時実行枠待ち",
  verify_running: "verify 実行中",
  pending_request: "スレッドの手配待ち",
  ready_soon: "次の巡回待ち",
} satisfies Record<DiagnosticBlock["kind"], string>;

export function shortReason(block: DiagnosticBlock | null) {
  return block ? reasons[block.kind] : "配達待ち";
}

export function canSendToThread(view: ThreadView, block: DiagnosticBlock | null) {
  return (
    view.state !== "done" &&
    (view.state !== "failed" || (view.casmId !== null && block?.action !== "close_or_redo"))
  );
}

// Older servers expose the queue and visible thread state, but no scheduler snapshot.
function fallbackBlock(
  project: string,
  inbox: InboxResponse,
  view: ThreadView,
  verify: boolean,
): DiagnosticBlock | null {
  const coord = view.thread === "coord";
  if (view.state === "done") return null;
  if (inbox.archived)
    return {
      kind: "project_archived",
      needsHuman: true,
      action: "unarchive_project",
      summary: "プロジェクトはアーカイブされています",
      resolution: "復元すると依頼を送れます。",
    };
  if (!inbox.hub.running)
    return {
      kind: "hub_stopped",
      needsHuman: true,
      action: "start_hub",
      command: "casm hub run",
      summary: "Hub が停止しています",
      resolution: "Hub を起動すると配達が再開します。",
    };
  if (view.state === "failed") {
    const failed = { kind: "failed", needsHuman: true, error: view.reason } as const;
    return coord
      ? {
          ...failed,
          action: "renew_coord",
          command: `casm coordinator renew ${project}`,
          summary: "調整役の実行に失敗しました",
          resolution: "調整役のセッションを更新してください。",
        }
      : view.casmId
        ? {
            ...failed,
            action: "send_to_resume",
            summary: "スレッドのターンに失敗しました",
            resolution: "メッセージを送って再開できます。",
          }
        : {
            ...failed,
            action: "close_or_redo",
            summary: "スレッドの実行に失敗しました",
            resolution: "スレッドを閉じるか、調整役にやり直しを依頼してください。",
          };
  }
  if (view.state === "working")
    return {
      kind: "working",
      needsHuman: false,
      action: coord ? "interrupt_coord" : "wait",
      summary: "ターンを実行中です",
      resolution: "実行中のターンが終わると次の入力を届けます。",
    };
  const card = openCardsOf(view)[0];
  if (card)
    return {
      kind: "blocked_card",
      needsHuman: true,
      action: "answer_card",
      cardId: card.card,
      summary: "カードの回答を待っています",
      resolution: "質問の選択肢から回答してください。",
    };
  const queuedRequest = view.undelivered.some(
    (e) => e.kind === "message" && (e.origin === "human" || e.vouched === true),
  );
  const queuedAnswer = view.undelivered.some((e) => e.kind === "card.answered");
  if (view.state === "paused" && !queuedRequest && !queuedAnswer)
    return {
      kind: "paused",
      needsHuman: true,
      action: "send_to_resume",
      summary: "自律再開を一時停止しています",
      resolution: "メッセージを送ると再開します。",
    };
  if (view.state === "waiting") {
    const dependencies = inbox.threads.filter(
      (t) => view.after.includes(t.thread) && t.state !== "done" && t.state !== "review_ready",
    );
    if (dependencies.length)
      return {
        kind: "waiting_after",
        needsHuman: false,
        action: "open_dependency",
        dependencies,
        summary: "先行スレッドの完了を待っています",
        resolution: "先行スレッドが確認待ちか完了になると起動します。",
      };
  }
  if (verify)
    return {
      kind: "verify_running",
      needsHuman: false,
      action: "wait",
      summary: "確認コマンドを実行しています",
      resolution: "検証結果が届くまでお待ちください。",
    };
  if (coord && !view.casmId && !queuedRequest)
    return {
      kind: "coord_unstarted",
      needsHuman: true,
      action: "send_to_resume",
      summary: "調整役が最初の依頼を待っています",
      resolution: "依頼を入力して送ってください。",
    };
  if (view.undelivered.length)
    return {
      kind: "ready_soon",
      needsHuman: false,
      action: "wait",
      summary: "未配達の入力があります",
      resolution: "Hub の次の巡回で配達します。",
    };
  return null;
}

// Mirrors the server's display rules for servers that do not send one, or sent a stale one.
function fallbackDisplay(view: ThreadView, block: DiagnosticBlock | null): ThreadDisplay {
  const show = (
    state: ThreadDisplay["state"],
    detail: Partial<ThreadDisplay> = {},
  ): ThreadDisplay => ({
    state,
    label: displayLabel(state),
    reason: block?.kind ?? null,
    summary: block?.summary ?? view.reason,
    action: block?.action ?? null,
    cardId: null,
    rejection: null,
    ...detail,
  });
  const card = openCardsOf(view)[0];
  if (card)
    return show("awaiting_answer", {
      reason: "blocked_card",
      summary: "カードの回答を待っています",
      action: "answer_card",
      cardId: card.card,
    });
  if (view.undelivered.length && !["working", "waiting", "failed", "done"].includes(view.state))
    return show(view.delivery?.owner === "hub" ? "delivering" : "resume_pending");
  if (view.state === "blocked")
    return show("no_question", {
      reason: "no_card",
      summary: "未回答のカードがありません。メッセージを送ると再開します。",
      action: "send_to_resume",
    });
  return show(view.state);
}

export function diagnosticFor(
  project: string,
  inbox: InboxResponse,
  view: ThreadView,
  diagnostics: DiagnosticsResponse | null | undefined,
  data?: ThreadResponse,
): DeliveryDiagnostic {
  const known =
    view.thread === "coord" ? diagnostics?.coordinator : diagnostics?.threads[view.thread];
  // Diagnostics and views refresh separately. Never offer an answer the view cannot take:
  // the card may be answered already, or its thread may have failed.
  const stale =
    !!known?.display &&
    (known.display.state === "awaiting_answer") !== openCardsOf(view).length > 0;
  if (known && (!stale || view.state === "failed"))
    return {
      ...known,
      display: (!stale && known.display) || fallbackDisplay(view, known.block),
    };
  const undelivered: UndeliveredCounts = {
    total: view.undelivered.length,
    human: 0,
    proxy: 0,
    report: 0,
    cardAnswer: 0,
    verify: 0,
    refused: 0,
    other: 0,
  };
  for (const event of view.undelivered) {
    if (event.kind === "message" && event.origin === "human") undelivered.human++;
    else if (event.kind === "message" && event.vouched === true) undelivered.proxy++;
    else if (event.kind === "report") undelivered.report++;
    else if (event.kind === "card.answered") undelivered.cardAnswer++;
    else if (event.kind === "verify.finished" || event.kind === "verify.skipped")
      undelivered.verify++;
    else if (event.kind === "thread.refused") undelivered.refused++;
    else undelivered.other++;
  }
  const verifyState = known?.verifyState ?? data?.verify?.state ?? null;
  const block = fallbackBlock(project, inbox, view, verifyState === "running");
  return {
    block,
    display: fallbackDisplay(view, block),
    undelivered,
    verifyState,
    deliveredAt: known?.deliveredAt ?? {},
  };
}

export function needsAction(
  block: DiagnosticBlock | null,
  diagnostics?: DiagnosticsResponse | null,
) {
  if (block?.needsHuman) return true;
  return (
    block?.action === "open_dependency" &&
    block.dependencies.some(
      (dep) =>
        diagnostics?.threads[dep.thread]?.block?.needsHuman ??
        ["paused", "blocked", "failed"].includes(dep.state),
    )
  );
}
