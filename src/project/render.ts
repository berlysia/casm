// casm project: what a person reads (inbox, thread read). Agent strings are cleaned of control
// and invisible characters here as well, and only this code adds the recommended/closed marks.
import { externalSender } from "./message-source.ts";
import { FAILED_CLOSE_LABEL } from "./types.ts";
import { sanitize } from "./protocol.ts";
import { cardsOf, isOpen, takesText, visible } from "./derive.ts";
import type { Card, ThreadState, ThreadView } from "./derive.ts";
import { overThreshold } from "./compact.ts";
import { filesOf } from "./files.ts";
import { COORD } from "./store.ts";
import type { Event, ProjectConfig } from "./store.ts";
import type { DiagnosticsResponse } from "./web/types.ts";
import {
  holdLabel,
  rerouteWorktreeBlock,
  unchangedLabel,
  unchangedWait,
  holdSource,
  requestLabels,
  requestNext,
  coordinatorRejection,
  STATE_LABELS,
  threadDisplay,
  rejectionNotice,
} from "./thread-state.ts";
import type { InboxJson } from "./types.ts";

export type { InboxJson } from "./types.ts";
export { STATE_LABELS };
const ORDER = Object.keys(STATE_LABELS) as ThreadState[];
const stateLabel = (state: ThreadState): string => `${state}（${STATE_LABELS[state]}）`;
const sayExample = (project: string): string => `casm say ${project} -- "依頼内容"`;
const line = (text: string): string => sanitize(text);
function cardBlock(
  card: Pick<Card, "card" | "question" | "options" | "recommended">,
  closed: boolean,
): string[] {
  const out = [`    ${card.card} ${line(card.question)}${closed ? "（閉じた）" : ""}`];
  card.options.forEach((option, index) => {
    const mark = index === card.recommended ? "（推奨）" : "";
    const prefix = closed ? "      -" : `      ${index + 1}.`;
    out.push(`${prefix} ${line(option.label)}${mark} — ${line(option.consequence)}`);
  });
  return out;
}
function openCardLines(view: ThreadView, project: string, closed = false): string[] {
  return view.cards
    .filter(isOpen)
    .flatMap((card) => [
      ...cardBlock(card, closed),
      ...(closed
        ? []
        : [
            `      回答: casm answer ${project} ${card.card} <番号>${takesText(card) ? '（文で答えるなら -- "<文>"）' : ""}`,
          ]),
    ]);
}
export function replies(events: Event[], count = 5): Event[] {
  return visible(events)
    .filter((e) => e.kind === "reply")
    .slice(-count);
}
export function threadHint(view: ThreadView, project: string, list: ThreadView[] = []): string {
  if (view.state === "waiting") {
    const wait = rerouteWorktreeBlock(view, list);
    if (wait) return wait.summary + "。" + wait.resolution;
  }
  if (view.unchanged)
    return line(
      [
        unchangedLabel(view.unchanged),
        view.unchanged.first,
        view.state !== "done" && unchangedWait(view.unchanged),
      ]
        .filter(Boolean)
        .join("　"),
    );
  const display = threadDisplay(view);
  if (display.read || display.passiveWait) return line(display.label + "　" + display.summary);
  if (view.humanWork)
    return line("あなたの作業待ち　" + view.humanWork.task + "　判断集中ビューで手順を確認し、結果を送ってください。");
  if (display.state === "no_question") {
    const command =
      view.thread === COORD
        ? "casm say " + project
        : "casm thread send " + project + " " + view.thread;
    return line(display.summary + "  " + command + ' -- "<発言>"');
  }
  if (display.state === "awaiting_answer") return "回答待ち";
  return display.answer || display.state === "resume_pending" ? line(display.summary ?? "") : "";
}
export function inboxText(
  project: string,
  list: ThreadView[],
  events: Event[],
  config: Pick<ProjectConfig, "compact"> = {},
  options?: { hubRunning?: boolean; diagnostics?: DiagnosticsResponse },
): string {
  project = line(project);
  const out: string[] = [`プロジェクト ${project}`];
  const roots = options?.diagnostics?.roots;
  if (roots) out.push("状態 " + line(roots.state), "設定 " + line(roots.config));
  const hubCommand = `casm hub run --project ${project}`;
  if (options?.hubRunning === false)
    out.push(`hub が動いていません。別端末で ${hubCommand} を起動してください`);
  const coord = list.find((view) => view.thread === COORD);
  const unstarted = coord === undefined || (coord.casmId === null && coord.state === "idle");
  out.push("", `調整役 ${unstarted ? "（未起動）" : stateLabel(coord.state)}`);
  const coordHint = coord && threadHint(coord, project);
  if (coordHint) out.push("  " + coordHint);
  if (coord?.cloneOutstanding) out.push(line(coord.cloneOutstanding));
  if (unstarted) out.push(`  依頼: ${sayExample(project)}`);
  if (coord !== undefined && coord.undelivered.length > 0)
    out.push(
      `  未配送 ${coord.undelivered.length} 件。${
        options?.hubRunning === true ? "hub が配送します" : `配送するには ${hubCommand}`
      }`,
    );
  if (coord !== undefined && (coord.state === "paused" || coord.state === "failed")) {
    out.push(`  理由: ${line(coord.reason ?? "")}`);
    out.push(
      coord.state === "paused"
        ? `  再開: casm say ${project} -- "<発言>"`
        : `  立て直し: casm coordinator renew ${project}`,
    );
  }
  const recent = replies(events);
  for (const e of events) {
    if (recent.includes(e)) {
      for (const text of sanitize(e.text as string, true).split("\n")) out.push(`│ ${text}`);
    } else if (
      e.kind === "protocol.rejected" &&
      e.thread === COORD &&
      e.feedback === true &&
      (coord?.undelivered.some((item) => item.seq === e.seq) ||
        recent.some((reply) => reply.casmId === e.casmId && reply.turn === e.turn))
    ) {
      out.push(
        "  ⚠ " +
          line(
            coordinatorRejection(
              e,
              list.find((v) => v.thread === e.target)?.title,
              coord,
              options?.diagnostics?.coordinator.block,
            ),
          ),
      );
    }
  }
  for (const request of options?.diagnostics?.coordinator.pendingRequests ?? [])
    out.push(
      "  起票待ち　" +
        line(request.title) +
        "　" +
        requestLabels[request.reason] +
        "。" +
        requestNext[request.reason],
    );
  if (coord !== undefined) out.push(...openCardLines(coord, project));
  const threads = list.filter((view) => view.thread !== COORD);
  if (threads.length === 0 && unstarted) {
    out.push("", "スレッドはまだありません。");
    if (options?.hubRunning === undefined) out.push(`  別端末で hub を起動: ${hubCommand}`);
    out.push(`  状況を見る: casm watch ${project}`);
  }
  for (const state of ORDER) {
    const group = threads.filter((view) => view.state === state);
    if (group.length === 0) continue;
    out.push("", stateLabel(state));
    for (const view of group) {
      const block = options?.diagnostics?.threads[view.thread]?.block;
      const marks = [
        block && (view.state === "waiting" || view.undelivered.length) ? line(block.summary) : null,
        view.handedTo ? "引き継ぎ済み → " + line(view.handedTo) : null,
        view.closedFailed ? FAILED_CLOSE_LABEL : null,
        view.deliveryHold ? line(holdLabel(view.deliveryHold)) : null,
        view.delivery
          ? line(view.delivery.label + (view.delivery.reason ? " " + view.delivery.reason : ""))
          : null,
        view.rejected > 0 ? `拒否 ${view.rejected}` : null,
        overThreshold(events, view, config) ? "長い" : null,
        view.after.length > 0 && state === "waiting"
          ? `待ち: ${line(view.after.join(", "))}`
          : null,
      ].filter(Boolean);
      out.push(
        `  ${line(view.thread)}  ${line(view.title)}  (${line(view.agent)})${marks.length > 0 ? `  ${marks.join("  ")}` : ""}`,
      );
      if (view.reason !== null && (state === "failed" || state === "paused"))
        out.push(`    理由: ${line(view.reason)}`);
      const hint = threadHint(view, project, list);
      if (hint) out.push("    " + hint);
      if (view.lastPost !== null) out.push(`    最後の post: ${line(view.lastPost).slice(0, 300)}`);
      for (const path of filesOf(events, view.thread)) out.push(`    ファイル: ${line(path)}`);
      out.push(...openCardLines(view, project, state === "done" || state === "failed"));
      const thread = line(view.thread);
      if (state === "review_ready" && !view.unchanged) {
        if (view.branch) out.push(`    ブランチ: ${line(view.branch)}`);
        // The hub takes it in alone; the command stays for delivering it by hand.
        out.push(
          `    ${view.delivery?.auto ? "手で納品するとき" : "納品案を確認"}: casm thread close ${project} ${thread} --verdict adopted`,
        );
      }
      if (state === "paused")
        out.push(`    再開: casm thread send ${project} ${thread} -- "<発言>"`);
      if (state === "working")
        for (const item of view.progress ?? []) {
          const mark = item.status === "done" ? "x" : item.status === "doing" ? "~" : " ";
          out.push(`    [${mark}] ${line(item.text)}`);
        }
    }
  }
  return `${out.join("\n")}\n`;
}
// One line per thread (closed ones included), in creation order: the short view of `inbox`.
export function threadListText(list: ThreadView[], project = "<プロジェクト>"): string {
  const threads = list
    .filter((view) => view.thread !== COORD)
    .toSorted((a, b) => (a.createdSeq ?? 0) - (b.createdSeq ?? 0));
  if (threads.length === 0)
    return `（スレッドはまだない。調整役への依頼は ${sayExample(line(project))}）\n`;
  return `${threads
    .map((view) => {
      const openCards = view.cards.filter(isOpen);
      const marks = [
        view.handedTo ? "引き継ぎ済み → " + line(view.handedTo) : null,
        view.closedFailed ? FAILED_CLOSE_LABEL : null,
        view.deliveryHold ? line(holdLabel(view.deliveryHold)) : null,
        view.delivery
          ? line(view.delivery.label + (view.delivery.reason ? " " + view.delivery.reason : ""))
          : null,
        threadHint(view, project, list),
        view.branch ? `ブランチ: ${line(view.branch)}` : null,
        openCards.length > 0
          ? `未回答カード: ${openCards.map((card) => card.card).join(", ")}`
          : null,
        view.after.length > 0 && view.state === "waiting"
          ? `待ち: ${line(view.after.join(", "))}`
          : null,
      ].filter(Boolean);
      return `${line(view.thread)}  ${stateLabel(view.state)}  ${line(view.agent)}  ${line(view.title)}${marks.length > 0 ? `  ${marks.join("  ")}` : ""}`;
    })
    .join("\n")}\n`;
}
export function threadListJson(list: ThreadView[]): object[] {
  return list
    .filter((view) => view.thread !== COORD)
    .toSorted((a, b) => (a.createdSeq ?? 0) - (b.createdSeq ?? 0))
    .map((view) => ({
      thread: view.thread,
      state: view.state,
      agent: view.agent,
      model: view.model,
      effort: view.effort,
      title: view.title,
      ...(view.deliveryHold && { deliveryHold: view.deliveryHold }),
      ...(view.delivery && { delivery: view.delivery }),
      createdAt: view.createdAt,
      tainted: view.tainted,
      openCards: view.cards.filter(isOpen).length,
      after: view.after,
    }));
}
export function inboxJson(list: ThreadView[], events: Event[]): InboxJson {
  return {
    replies: replies(events).map((e) => ({
      seq: e.seq,
      at: e.at,
      text: e.text,
      tainted: e.tainted,
    })),
    threads: list,
  };
}
export function threadEvents(events: Event[], thread: string): Event[] {
  const known = visible(events);
  const cards = cardsOf(known);
  const proposals = new Set(
    known.filter((e) => e.kind === "memory.proposed" && e.thread === thread).map((e) => e.seq),
  );
  return events.filter(
    (e) =>
      e.thread === thread ||
      (e.kind === "card.answered" && cards.get(e.card as string)?.thread === thread) ||
      (e.kind === "report" && e.about === thread) ||
      ((e.kind === "memory.accepted" || e.kind === "memory.applied") &&
        typeof e.proposal === "number" &&
        proposals.has(e.proposal)) ||
      (e.kind === "memory.rejected" && typeof e.about === "number" && proposals.has(e.about)),
  );
}
function eventSummary(event: Event, deletions: Set<number>): string {
  const field = (name: string): string => {
    const value = event[name];
    return typeof value === "string" || typeof value === "number" ? line(String(value)) : "";
  };
  if (event.kind === "protocol.rejected" && event.action === "thread.close")
    return "終了を拒否　" + field("reason");
  switch (event.kind) {
    case "protocol.rejected":
      return event.feedback === true
        ? line(coordinatorRejection(event))
        : rejectionNotice(field("reason")).text;
    case "thread.created":
      return [field("title"), field("agent"), field("mode")].filter(Boolean).join("  ");
    case "card.relayed":
      return `${field("about")} ${field("card")}`;
    case "card.answered":
      return [
        field("card"),
        typeof event.option === "number" ? `${field("option")}（${field("label")}）` : "文で回答",
        field("text") && `「${field("text")}」`,
      ]
        .filter(Boolean)
        .join(" ");
    case "card.withdrawn":
      return `${field("card")} を取り下げ　${field("reason")}`;
    case "card.reminded":
      return `${field("card")} の状態を確認`;
    case "delivery.hold.refused":
      return "納品前確認の申請を拒否　" + field("reason");
    case "delivery.hold":
      return (
        (event.hold ? "納品前確認（" + holdSource(event) + "）" : "納品前確認を解除") +
        "　" +
        field("reason")
      );
    case "taint.cleared":
      return "本人が外部参照の印を取り消し（#" + field("through") + " まで）　" + field("reason");
    case "delivery.publishing":
      return "デフォルトブランチへの取り込みを開始";
    case "thread.reviewed":
      return ["調整役確認済み", field("head"), field("checks")].join("  ");
    case "verify.prioritize":
      return "調整役が検査を先頭に回した　" + field("reason");
    case "thread.handoff":
      return "引き継ぎ先　" + field("to");
    case "thread.closed":
      if (event.handedTo) return "引き継ぎ済み → " + field("handedTo") + "　" + field("reason");
      if (event.unchanged && event.from === COORD) return "変更なしで完了　" + field("reason");
      if (event.unchanged === true) return "作業ブランチに変更がないため報告の受領で終了";
      return event.from === COORD ? "調整役が失敗後に終了　" + field("reason") : field("verdict");
    case "state": {
      const state = field("state") as ThreadState;
      return [ORDER.includes(state) ? stateLabel(state) : state, field("reason")]
        .filter(Boolean)
        .join("  ");
    }
    case "capture.retired":
      return field("path") + " を片付けました（版 " + field("commit") + "）";
    case "file.put":
      return field("path");
    case "ledger.lookup":
      return [
        "イベントログを参照",
        Array.isArray(event.lookupSeqs) ? event.lookupSeqs.map((n) => `#${n}`).join(" ") : "",
        field("about"),
        field("query"),
      ]
        .filter(Boolean)
        .join("　");
    case "memory.lookup":
      return ["記憶を参照", field("topic"), field("refused")].filter(Boolean).join("　");
    case "memory.delete.requested":
      return [field("topic"), field("why")].join("  ");
    case "memory.deleted":
      return field("topic");
    case "memory.proposed":
      return [field("topic"), field("op"), field("why"), field("text")].filter(Boolean).join("  ");
    case "memory.accepted":
    case "memory.applied":
    case "memory.rejected": {
      const proposal = field("proposal") || field("about");
      const label = deletions.has(Number(proposal)) ? "削除依頼" : "提案";
      return [field("topic"), proposal && `${label} seq ${proposal}`, field("reason")]
        .filter(Boolean)
        .join("  ");
    }
    default:
      if (typeof event.text === "string")
        return sanitize(event.text, true).replaceAll("\n", "\n  ");
      return field("question") || field("reason");
  }
}
// `context` is the whole conversation when `events` is a part of it (one post by --seq), so a
// refusal shown alone still names the deletion request it answers.
export function threadText(events: Event[], context: Event[] = events): string {
  const deletions = new Set(
    context.filter((e) => e.kind === "memory.delete.requested").map((e) => e.seq),
  );
  return `${events
    .flatMap((event) => {
      const sender =
        event.kind !== "message"
          ? ""
          : event.origin === "human"
            ? "（本人）"
            : event.origin === "agent" && event.vouched === true
              ? " " + externalSender(event.from)
              : event.from === COORD
                ? "（調整役）"
                : "";
      const header = `[seq ${event.seq}] ${line(event.at)} ${line(event.kind)} ${line(event.origin)}${sender}`;
      if (event.kind === "ask" && Array.isArray(event.options)) {
        return [
          header,
          ...cardBlock(
            {
              card: `c-${event.seq}`,
              question: String(event.question ?? ""),
              options: event.options as Card["options"],
              recommended: event.recommended as number,
            },
            false,
          ),
        ];
      }
      return [`${header} ${eventSummary(event, deletions)}`.trimEnd()];
    })
    .join("\n")}\n`;
}
