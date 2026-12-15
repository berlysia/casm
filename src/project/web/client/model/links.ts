import type { Card, ThreadView } from "../../../types.ts";
import { isCardAnswerable, isCoordinator } from "./cards.ts";
import { clip } from "./text.ts";

type Owner = Pick<ThreadView, "thread" | "role" | "title" | "state" | "cards">;
// What an id in a message stands for, when this project knows it. `open`: a question still waiting
// for the person, so the link can say so before anyone answers.
export type IdTarget =
  | { kind: "thread"; id: string; label: string }
  | { kind: "card"; id: string; label: string; open: boolean };

// Every id this project knows, as text that stays the same while nothing a link shows changes,
// so a page can keep its rendered posts across refreshes of the inbox.
export function idTargets(owners: readonly Owner[]): string {
  const targets: Record<string, IdTarget> = {};
  for (const owner of owners) {
    for (const id of [owner.thread, ...owner.cards.map((c) => c.card)]) {
      const target = idTarget(id, owners);
      if (target) targets[id] = target;
    }
  }
  return JSON.stringify(targets);
}

export function idTarget(id: string, owners: readonly Owner[]): IdTarget | null {
  if (id.startsWith("t-")) {
    const owner = owners.find((o) => o.thread === id && !isCoordinator(o));
    return owner
      ? { kind: "thread", id, label: `スレッド「${owner.title || owner.thread}」を開く` }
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
    };
  }
  return null;
}
