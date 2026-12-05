// casm project: what a person reads (inbox, thread read). Agent strings are cleaned of control
// and invisible characters here as well, and only this code adds the recommended/closed marks.
import { sanitize } from "./protocol.ts";
import { cardsOf, visible } from "./derive.ts";
import type { Card, ThreadState, ThreadView } from "./derive.ts";
import { COORD } from "./store.ts";
import type { Event } from "./store.ts";

const ORDER: ThreadState[] = [
  "blocked",
  "review_ready",
  "failed",
  "paused",
  "working",
  "waiting",
  "idle",
  "done",
];
const line = (text: string): string => sanitize(text);
// Lines other modules add under a thread's row (files, length marks).
const rowExtras: ((view: ThreadView, events: Event[]) => string | null)[] = [];
export function addRowExtra(extra: (view: ThreadView, events: Event[]) => string | null): void {
  rowExtras.push(extra);
}

function cardBlock(card: Card, closed: boolean): string[] {
  const out = [`    ${card.card} ${line(card.question)}${closed ? "（閉じた）" : ""}`];
  card.options.forEach((option, index) => {
    const mark = index === card.recommended ? "（推奨）" : "";
    const prefix = closed ? "      -" : `      ${index + 1}.`;
    out.push(`${prefix} ${line(option.label)}${mark} — ${line(option.consequence)}`);
  });
  return out;
}
export function replies(events: Event[], count = 5): Event[] {
  return visible(events)
    .filter((e) => e.kind === "reply")
    .slice(-count);
}
export function inboxText(project: string, list: ThreadView[], events: Event[]): string {
  const out: string[] = [`プロジェクト ${project}`];
  const coord = list.find((view) => view.thread === COORD);
  out.push(
    "",
    `調整役 ${coord?.casmId === null ? "（未起動。casm say で話しかける）" : (coord?.state ?? "")}`,
  );
  if (coord !== undefined && (coord.state === "paused" || coord.state === "failed")) {
    out.push(`  理由: ${line(coord.reason ?? "")}`);
    out.push(
      coord.state === "paused"
        ? `  再開: casm say ${project} -- <発言>`
        : `  立て直し: casm coordinator renew ${project}`,
    );
  }
  for (const reply of replies(events))
    for (const text of sanitize(reply.text as string, true).split("\n")) out.push(`│ ${text}`);
  for (const card of coord?.cards.filter((c) => c.answered === null) ?? [])
    out.push(...cardBlock(card, false));
  const threads = list.filter((view) => view.thread !== COORD);
  for (const state of ORDER) {
    const group = threads.filter((view) => view.state === state);
    if (group.length === 0) continue;
    out.push("", state);
    for (const view of group) {
      const marks = [
        view.tainted ? "外を読んだ" : null,
        view.rejected > 0 ? `拒否 ${view.rejected}` : null,
      ].filter(Boolean);
      out.push(
        `  ${view.thread}  ${line(view.title)}  (${view.agent})${marks.length > 0 ? `  ${marks.join("  ")}` : ""}`,
      );
      if (view.reason !== null && (state === "failed" || state === "paused"))
        out.push(`    理由: ${line(view.reason)}`);
      if (view.lastPost !== null) out.push(`    最後の post: ${line(view.lastPost).slice(0, 300)}`);
      for (const extra of rowExtras) {
        const text = extra(view, events);
        if (text !== null) out.push(`    ${text}`);
      }
      const closed = state === "done" || state === "failed";
      for (const card of view.cards.filter((c) => c.answered === null))
        out.push(...cardBlock(card, closed));
    }
  }
  return `${out.join("\n")}\n`;
}
export function inboxJson(list: ThreadView[], events: Event[]): object {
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
  const cards = cardsOf(visible(events));
  return events.filter(
    (e) =>
      e.thread === thread ||
      (e.kind === "card.answered" && cards.get(e.card as string)?.thread === thread) ||
      (e.kind === "report" && e.about === thread),
  );
}
export function threadText(events: Event[]): string {
  return `${events
    .map((e) => {
      const summary =
        typeof e.text === "string"
          ? line(e.text).slice(0, 500)
          : typeof e.question === "string"
            ? line(e.question)
            : typeof e.state === "string"
              ? String(e.state)
              : typeof e.reason === "string"
                ? line(e.reason)
                : "";
      return `[seq ${e.seq}] ${e.at} ${e.kind} ${e.origin}${e.tainted === true ? " 外を読んだ" : ""} ${summary}`.trimEnd();
    })
    .join("\n")}\n`;
}
