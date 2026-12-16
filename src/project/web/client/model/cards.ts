import type { Card, ThreadView } from "../../../types.ts";

// Delivery stages where the next step is the person approving a delivery plan.
const APPROVAL_STAGES = new Set(["review", "integrated", "stopped"]);

export function isCardOpen(card: Pick<Card, "answered" | "withdrawn">): boolean {
  return card.answered === null && !card.withdrawn;
}

export function isCardAnswerable(
  card: Pick<Card, "answered" | "withdrawn">,
  owner: Pick<ThreadView, "state">,
): boolean {
  return isCardOpen(card) && owner.state !== "done" && owner.state !== "failed";
}

export function isCoordinator(owner: Pick<ThreadView, "thread" | "role">): boolean {
  return owner.thread === "coord" || owner.role === "coordinator";
}

// What became of a card, or of its thread while the card waits. Names whoever asked the question.
export function cardNote(
  card: Pick<Card, "answered" | "withdrawn" | "proceeding">,
  owner: Pick<ThreadView, "thread" | "role" | "state">,
): string | null {
  const asker = isCoordinator(owner) ? "調整役" : "スレッド";
  if (isCardAnswerable(card, owner))
    return card.proceeding
      ? `推奨で進めています。別の選択肢を選ぶと、${asker}がその答えに合わせてやり直します`
      : null;
  if (card.answered) return `回答済み　${answerLabel(card.answered)}`;
  return card.withdrawn
    ? `${asker}が先に進んだため取り下げ`
    : `${asker}が終了したため回答できません`;
}

// How an answer reads in one line: the option chosen, and whether the person wrote words.
// Words without an option read 自由記述; the words themselves are shown apart from this.
export function answerLabel(answered: NonNullable<Card["answered"]>): string {
  if (answered.option === null) return "自由記述";
  const chosen = `${answered.option}. ${answered.label ?? ""}`;
  return answered.text ? `${chosen}＋自由記述` : chosen;
}

// A question a thread or the coordinator asked takes the person's own words; the hub's gates
// take an option only (the server refuses words on them).
export function takesText(card: Pick<Card, "origin">): boolean {
  return card.origin === "agent";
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

// A thread whose work waits for the person to approve a delivery plan. The coordinator pane
// shows it as a card so the person can approve without opening the thread.
export function awaitsDeliveryApproval(
  owner: Pick<ThreadView, "role" | "thread" | "state" | "branch" | "delivery">,
): boolean {
  return (
    owner.role === "thread" &&
    owner.thread !== "coord" &&
    !!owner.branch &&
    owner.delivery?.owner === "人" &&
    !!owner.delivery.review &&
    owner.delivery.automation?.state !== "waiting" &&
    !owner.delivery.auto &&
    APPROVAL_STAGES.has(owner.delivery.stage) &&
    !["working", "waiting", "done"].includes(owner.state)
  );
}
