// The "質問への回答" scene accepts only the question card: each broken reading is reported.
import { expect, test } from "@playwright/test";
import { questionCardProblems, type CardSeen } from "./question-card.ts";

const question = "回答の入力欄を、選択肢の下と上のどちらに置きますか？";
const seen: CardSeen = { badge: "質問", question, answerBox: true, approve: false };

test("質問のカードはそのまま通る", () => {
  expect(questionCardProblems(seen, question)).toEqual([]);
});

test("承認のカードや取り違えたカードは落ちる", () => {
  const approval: CardSeen = {
    badge: "納品の承認",
    question: "この変更の取り込みを承認しますか？",
    answerBox: false,
    approve: true,
  };
  expect(questionCardProblems(approval, question)).toHaveLength(4);
  expect(questionCardProblems({ ...seen, badge: "確認カード" }, question)).toHaveLength(1);
  expect(questionCardProblems({ ...seen, question: "別の問い" }, question)).toHaveLength(1);
  expect(questionCardProblems({ ...seen, answerBox: false }, question)).toHaveLength(1);
  expect(questionCardProblems({ ...seen, approve: true }, question)).toHaveLength(1);
});
