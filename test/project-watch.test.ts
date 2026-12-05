import assert from "node:assert/strict";
import { test } from "node:test";
import { appendEvents, readEvents } from "../src/project/store.ts";
import { handleLine, screen } from "../src/project/watch.ts";
import { cli } from "./helpers.ts";
import { human, projectBox } from "./project-helpers.ts";

function seedCard(box: ReturnType<typeof projectBox>): string {
  const [, ask] = appendEvents(box.dir, "demo", () => [
    {
      kind: "thread.created",
      origin: "human",
      thread: "t-0000000c",
      casmId: "00000000-0000-4000-8000-00000000000c",
      handle: "codex:casm-00000000-0000-4000-8000-00000000000c",
      title: "blocked one",
      agent: "codex",
    },
    {
      kind: "ask",
      origin: "agent",
      thread: "t-0000000c",
      question: "どれ",
      options: [
        { label: "A", consequence: "a" },
        { label: "B", consequence: "b" },
      ],
      recommended: 1,
    },
  ]);
  return `c-${ask!.seq}`;
}

test("watch shows the inbox with the answer help under it", () => {
  const box = projectBox();
  try {
    const card = seedCard(box);
    const text = screen(box.dir, "demo", "メモ");
    assert.match(text, /プロジェクト demo/);
    assert(text.includes(card));
    assert.match(text, /メモ\nカードに答える: <カード> <番号>/);
  } finally {
    box.cleanup();
  }
});

test("a typed line answers a card for the person and is refused for an agent", () => {
  const box = projectBox();
  try {
    const card = seedCard(box);
    assert.match(
      handleLine(box.dir, "demo", `${card} 1`, { CLAUDECODE: "1" }, human)!,
      /^答えられなかった: /,
    );
    assert.match(handleLine(box.dir, "demo", "c-1", {}, human)!, /^分からない入力/);
    assert.equal(handleLine(box.dir, "demo", "  ", {}, human), "");
    assert.equal(handleLine(box.dir, "demo", "q", {}, human), null);
    assert.equal(handleLine(box.dir, "demo", `${card} 2`, {}, human), `${card} に 2（B）と答えた`);
    const answered = readEvents(box.dir, "demo").at(-1)!;
    assert.equal(answered.kind, "card.answered");
    assert.equal(answered.origin, "human");
  } finally {
    box.cleanup();
  }
});

test("without a terminal, casm watch prints the inbox once and exits", async () => {
  const box = projectBox();
  try {
    const out = await cli(box.env, ["watch", "demo"]);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /^プロジェクト demo/);
  } finally {
    box.cleanup();
  }
});
