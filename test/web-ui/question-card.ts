// What the "質問への回答" scene must have captured: the question card with its answer box, not
// the delivery card that was expanded before it. Kept free of Playwright so the check can be
// tried on broken input without a browser.
export type CardSeen = {
  // The kind badge at the start of the card's summary row.
  badge: string;
  question: string;
  answerBox: boolean;
  approve: boolean;
};

export function questionCardProblems(seen: CardSeen, question: string): string[] {
  const problems: string[] = [];
  if (seen.badge !== "質問") problems.push(`種類の表示が「質問」ではなく「${seen.badge}」`);
  if (seen.question !== question) problems.push(`問いが「${seen.question}」`);
  if (!seen.answerBox) problems.push("自由記述の入力欄がない");
  if (seen.approve) problems.push("取り込みの承認ボタンがある");
  return problems;
}
