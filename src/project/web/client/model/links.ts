import type { Card, ThreadView } from "../../../types.ts";
import { isCardAnswerable, isCoordinator } from "./cards.ts";
import { awaitsPerson, displayLabel } from "./status.ts";
import { clip } from "./text.ts";

type Owner = Pick<ThreadView, "thread" | "role" | "title" | "state" | "cards">;
// Where the thing an id names stands now, read from the ledger when the page shows it, not when the
// post was written. `detail` is what a narrow screen may drop. `tone`: "open" asks for the person,
// "settled" is over, "plain" is anything in between.
export type IdBadge = { text: string; detail?: string; tone: "open" | "settled" | "plain" };
// What an id in a message stands for, when this project knows it. `open`: a question still waiting
// for the person, so the link can say so before anyone answers.
export type IdTarget =
  | { kind: "thread"; id: string; label: string; badge: IdBadge }
  | { kind: "card"; id: string; label: string; open: boolean; badge: IdBadge };
// A thread's state as lists show it (diagnostics' display), when the page has it.
export type DisplayOf = (thread: string) => string | undefined;

// Every id this project knows, as text that stays the same while nothing a link shows changes,
// so a page can keep its rendered posts across refreshes of the inbox.
export function idTargets(owners: readonly Owner[], displayOf?: DisplayOf): string {
  const targets: Record<string, IdTarget> = {};
  for (const owner of owners) {
    for (const id of [owner.thread, ...owner.cards.map((c) => c.card)]) {
      const target = idTarget(id, owners, displayOf);
      if (target) targets[id] = target;
    }
  }
  return JSON.stringify(targets);
}

// The one place that words a card's state beside its id, in the words of the card's own note
// (cardNote, answerLabel): an answer in words alone reads 自由記述, words beside an option add ＋自由記述.
export function cardBadge(
  card: Pick<Card, "answered" | "withdrawn">,
  open: boolean,
): IdBadge {
  if (open) return { text: "未回答", tone: "open" };
  const answered = card.answered;
  if (answered?.option === null) return { text: "回答済み 自由記述", tone: "settled" };
  if (answered)
    return {
      text: `回答済み ${answered.option}`,
      detail: `${answered.label ?? ""}${answered.text ? "＋自由記述" : ""}`,
      tone: "settled",
    };
  if (card.withdrawn) return { text: "取り下げ", tone: "settled" };
  return { text: "回答できない", tone: "settled" };
}
export function threadBadge(state: string): IdBadge {
  return {
    text: displayLabel(state),
    tone:
      state === "done"
        ? "settled"
        : awaitsPerson({ state } as Parameters<typeof awaitsPerson>[0])
          ? "open"
          : "plain",
  };
}

export function idTarget(
  id: string,
  owners: readonly Owner[],
  displayOf?: DisplayOf,
): IdTarget | null {
  if (id.startsWith("t-")) {
    const owner = owners.find((o) => o.thread === id && !isCoordinator(o));
    return owner
      ? {
          kind: "thread",
          id,
          label: `スレッド「${owner.title || owner.thread}」を開く`,
          badge: threadBadge(displayOf?.(id) ?? owner.state),
        }
      : null;
  }
  for (const owner of owners) {
    const card = owner.cards.find((c: Card) => c.card === id);
    if (!card) continue;
    const open = isCardAnswerable(card, owner);
    const asker = isCoordinator(owner) ? "調整役" : `「${owner.title || owner.thread}」`;
    return {
      kind: "card",
      id,
      open,
      label: `${asker}の${open ? "未回答の" : ""}質問へ移動: ${clip(card.question, 60)}`,
      badge: cardBadge(card, open),
    };
  }
  return null;
}
