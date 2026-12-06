import type { Card, ThreadView } from "../../../derive.ts";

export function isCardOpen(card: Pick<Card, "answered" | "withdrawn">): boolean {
  return card.answered === null && !card.withdrawn;
}

export function isCardAnswerable(
  card: Pick<Card, "answered" | "withdrawn">,
  owner: Pick<ThreadView, "state">,
): boolean {
  return isCardOpen(card) && owner.state !== "done" && owner.state !== "failed";
}

export function openCardsOf(owner: Pick<ThreadView, "state" | "cards">): Card[] {
  return owner.cards.filter((card) => isCardAnswerable(card, owner));
}

export function cardOptions(card: Pick<Card, "options" | "recommended" | "answered">) {
  const chosen = card.answered ? Number(card.answered.option) : null;
  return card.options.map((option, index) => ({
    ...option,
    number: index + 1,
    recommended: index === card.recommended,
    chosen: index + 1 === chosen,
  }));
}
