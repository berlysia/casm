import type { Event, ThreadState, ThreadView } from "./types.ts";
import type { DiagnosticBlock, ThreadDisplay } from "./web/types.ts";

// Threads awaiting the person come first, followed by active and finished work.
export const STATE_LABELS: Record<ThreadState, string> = {
  blocked: "停止中",
  review_ready: "確認待ち",
  failed: "失敗",
  paused: "一時停止",
  working: "作業中",
  waiting: "依存待ち",
  idle: "待機中",
  done: "完了",
};

const askErrors = new Map([
  ["bad question", "質問文は1〜300文字で入力する必要があります。"],
  ["missing question", "質問文がありません。"],
  ["bad options", "選択肢は2〜4件で、各項目に名前（1〜40文字）と説明（1〜200文字）が必要です。"],
  ["bad recommended", "推奨する選択肢の番号が正しくありません。"],
  ["label carries a hub mark", "選択肢にシステム専用の印が含まれています。"],
]);

export function rejectionNotice(reason: string) {
  const code = reason.replace(/^ask: /, "");
  const length = /^question length (\d+) \((\d+)-(\d+)\)$/.exec(code);
  if (length)
    return {
      ask: true,
      text: `質問カードが届いていません。質問文は${length[1]}文字で、${length[1] === "0" ? "下限の" + length[2] + "文字に達していません" : "上限の" + length[3] + "文字を超えています"}。`,
    };
  const ask = reason.startsWith("ask: ") || askErrors.has(code);
  const detail =
    askErrors.get(code) ??
    (code === "newline not allowed"
      ? "改行は使えません。"
      : code === "forbidden character"
        ? "使用できない文字が含まれています。"
        : code.startsWith("unknown key")
          ? "未対応の項目が含まれています。"
          : "書式を確認してください。");
  return {
    ask,
    text: (ask ? "質問カードが届いていません。" : "指示の一部が受理されませんでした。") + detail,
  };
}

export function turnRejection(events: Event[], thread: string, casmId: unknown, turn: unknown) {
  const errors = events
    .filter(
      (e) =>
        e.kind === "protocol.rejected" &&
        e.thread === thread &&
        e.casmId === casmId &&
        e.turn === turn &&
        typeof e.reason === "string",
    )
    .map((e) => String(e.reason));
  return errors.findLast((reason) => rejectionNotice(reason).ask) ?? errors.at(-1);
}

export function threadDisplay(
  view: ThreadView,
  block: DiagnosticBlock | null = null,
  delivering = view.delivery?.owner === "hub",
): ThreadDisplay {
  const base: ThreadDisplay = {
    state: view.state,
    label: STATE_LABELS[view.state],
    reason: block?.kind ?? null,
    summary: block?.summary ?? view.reason,
    action: block?.action ?? null,
    cardId: null,
    rejection: null,
  };
  if (view.closedFailed) return { ...base, label: "失敗後に終了" };
  if (view.state === "done" || view.state === "failed") return base;
  const card = view.cards.find((c) => !c.answered && !c.withdrawn);
  if (card)
    return {
      ...base,
      state: "awaiting_answer",
      label: "回答待ち",
      reason: "blocked_card",
      summary: "カードの回答を待っています",
      action: "answer_card",
      cardId: card.card,
    };
  if (view.undelivered.some((e) => e.kind === "card.answered")) {
    base.answer = "pending";
    base.summary = "回答を受け付けました。スレッドへの配達待ちです。再回答は不要です。";
  }
  if (view.undelivered.length && !["working", "waiting"].includes(view.state))
    return delivering
      ? { ...base, state: "delivering", label: "納品中" }
      : {
          ...base,
          state: "resume_pending",
          label: "再開待ち",
          summary: base.answer ? base.summary : (block?.summary ?? "入力の配達待ちです。"),
        };
  if (view.state === "working" && view.receivedAnswer && !base.answer)
    return { ...base, answer: "working", summary: "回答が届き、作業中です。" };
  if (view.state !== "blocked") return base;
  const rejection = view.turnRejection ?? null;
  const notice = rejection ? rejectionNotice(rejection) : null;
  const reason = view.reason?.trim();
  const stopped = view.receivedAnswer
    ? "回答が届いた後、再び停止しました。"
    : "質問カードなしで停止しました。";
  const explanation = reason
    ? "スレッドの報告「" + reason + "」"
    : notice?.ask
      ? "ほかの停止理由は報告されていません。"
      : "停止理由は不明です。";
  const action = notice?.ask
    ? "このスレッドに「質問カードを直して再送して」と依頼してください。"
    : reason
      ? "対応状況や次の指示をこのスレッドに送ってください。"
      : "「停止理由と必要な対応を教えて」とこのスレッドに送ってください。";
  return {
    ...base,
    state: "no_question",
    label: "連絡待ち",
    action: "send_to_resume",
    rejection,
    ...(view.receivedAnswer && { answer: "stopped" as const }),
    reason: rejection ? "protocol_rejected" : "no_card",
    summary:
      (notice?.ask && !view.receivedAnswer ? "" : stopped) +
      (notice?.text ?? "") +
      explanation +
      action,
  };
}
