// casm project: what a person reads (inbox, thread read). Agent strings are cleaned of control
// and invisible characters here as well, and only this code adds the recommended/closed marks.
import { sanitize } from "./protocol.ts";
import { cardsOf, visible } from "./derive.ts";
import type { Card, ThreadState, ThreadView } from "./derive.ts";
import { overThreshold } from "./compact.ts";
import { filesOf } from "./files.ts";
import { COORD } from "./store.ts";
import type { Event, ProjectConfig } from "./store.ts";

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
export function inboxText(
  project: string,
  list: ThreadView[],
  events: Event[],
  config: Pick<ProjectConfig, "compact"> = {},
): string {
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
        overThreshold(events, view, config) ? "長い" : null,
        view.after.length > 0 && state === "waiting" ? `待ち: ${view.after.join(", ")}` : null,
      ].filter(Boolean);
      out.push(
        `  ${view.thread}  ${line(view.title)}  (${view.agent})${marks.length > 0 ? `  ${marks.join("  ")}` : ""}`,
      );
      if (view.reason !== null && (state === "failed" || state === "paused"))
        out.push(`    理由: ${line(view.reason)}`);
      if (view.lastPost !== null) out.push(`    最後の post: ${line(view.lastPost).slice(0, 300)}`);
      for (const path of filesOf(events, view.thread)) out.push(`    棚: ${line(path)}`);
      const closed = state === "done" || state === "failed";
      for (const card of view.cards.filter((c) => c.answered === null))
        out.push(...cardBlock(card, closed));
    }
  }
  return `${out.join("\n")}\n`;
}
// One line per thread (closed ones included), in creation order: the short view of `inbox`.
export function threadListText(list: ThreadView[]): string {
  const threads = list
    .filter((view) => view.thread !== COORD)
    .toSorted((a, b) => (a.createdSeq ?? 0) - (b.createdSeq ?? 0));
  if (threads.length === 0) return "（スレッドはまだない）\n";
  return `${threads
    .map((view) => {
      const marks = [
        view.tainted ? "外を読んだ" : null,
        view.cards.some((c) => c.answered === null) ? "カード" : null,
        view.after.length > 0 && view.state === "waiting" ? `待ち: ${view.after.join(", ")}` : null,
      ].filter(Boolean);
      return `${view.thread}  ${view.state.padEnd(12)}  ${view.agent.padEnd(8)}  ${line(view.title)}${marks.length > 0 ? `  ${marks.join("  ")}` : ""}`;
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
      title: view.title,
      createdAt: view.createdAt,
      tainted: view.tainted,
      openCards: view.cards.filter((c) => c.answered === null).length,
      after: view.after,
    }));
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
