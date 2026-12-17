import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { appendEvents, readEvents } from "../src/project/store.ts";
import { handleLine, isHubRunning, screen } from "../src/project/watch.ts";
import { acquireKeyedLock } from "../src/state.ts";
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
  const box = projectBox({}, { ps: "optional" });
  try {
    const card = seedCard(box);
    const text = screen(box.dir, "demo", "メモ");
    assert.match(text, /プロジェクト demo/);
    assert(text.includes(card));
    assert.match(text, /メモ\n回答: <カード> <番号>.*say <発言>.*更新: r.*ヘルプ: \?.*終了: q/);
  } finally {
    box.cleanup();
  }
});

test("a typed line answers a card for the person and is refused for an agent", () => {
  const box = projectBox({}, { ps: "optional" });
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
    const answered = readEvents(box.dir, "demo").findLast((e) => e.kind === "card.answered")!;
    assert.equal(answered.origin, "human");
    const words = seedCard(box);
    assert.equal(
      handleLine(box.dir, "demo", `${words} -  まず  原因を調べて`, {}, human),
      `${words} に文で答えた`,
    );
    assert.equal(
      readEvents(box.dir, "demo").findLast((e) => e.kind === "card.answered")!.text,
      "まず  原因を調べて",
    );
    const supplement = seedCard(box);
    assert.equal(
      handleLine(box.dir, "demo", `${supplement} 1 ただし後で`, {}, human),
      `${supplement} に 1（A）に文を添えて答えた`,
    );
    assert.match(handleLine(box.dir, "demo", `${supplement} -`, {}, human)!, /文だけで答える/);
  } finally {
    box.cleanup();
  }
});

test("without a terminal, casm watch prints the inbox once and exits", async () => {
  const box = projectBox({}, { ps: "optional" });
  try {
    const out = await cli(box.env, ["watch", "demo"]);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /^プロジェクト demo/);
  } finally {
    box.cleanup();
  }
});

test("watch detects a live hub lock without creating state", () => {
  const box = projectBox({}, { ps: "optional" });
  try {
    const absent = join(box.dir, "absent");
    assert.equal(isHubRunning(absent), false);
    assert.equal(existsSync(absent), false);
    assert.match(screen(box.dir, "demo", ""), /hub が動いていません/);
    const release = acquireKeyedLock(box.dir, "casm-hub");
    try {
      assert.equal(isHubRunning(box.dir), true);
      assert.doesNotMatch(screen(box.dir, "demo", ""), /hub が動いていません/);
    } finally {
      release();
    }
    const lock = join(box.dir, "locks", "casm-hub");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, start: "stale" }), { mode: 0o600 });
    assert.equal(isHubRunning(box.dir), false);
    assert.equal(existsSync(lock), true);
  } finally {
    box.cleanup();
  }
});

test("watch can send a message to the coordinator, reload and show help", () => {
  const box = projectBox({}, { ps: "optional" });
  try {
    for (const command of ["r", "reload"])
      assert.equal(handleLine(box.dir, "demo", command, {}, human), "更新しました");
    for (const command of ["?", "help"])
      assert.match(handleLine(box.dir, "demo", command, {}, human)!, /say README を確認して/);
    assert.equal(handleLine(box.dir, "demo", "say", {}, human), "分からない入力: say");
    assert.match(
      handleLine(box.dir, "demo", "say README  を確認して", {}, human)!,
      /受け付けました/,
    );
    const message = readEvents(box.dir, "demo").at(-1)!;
    assert.equal(message.kind, "message");
    assert.equal(message.thread, "coord");
    assert.equal(message.origin, "human");
    assert.equal(message.text, "README  を確認して");
  } finally {
    box.cleanup();
  }
});
