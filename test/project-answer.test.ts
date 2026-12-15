import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { answer, close, say, send } from "../src/project/human.ts";
import { append, appendEvents, readEvents } from "../src/project/store.ts";
import { cli } from "./helpers.ts";
import { human, noTty, projectBox } from "./project-helpers.ts";

const T = "t-0123abcd";
function seedCard(box: ReturnType<typeof projectBox>, thread = T): string {
  const [, ask] = appendEvents(box.dir, "demo", () => [
    {
      kind: "thread.created",
      origin: "human",
      thread,
      casmId: "00000000-0000-4000-8000-000000000001",
      handle: "codex:casm-00000000-0000-4000-8000-000000000001",
      title: "t",
      agent: "codex",
    },
    {
      kind: "ask",
      origin: "agent",
      thread,
      casmId: "00000000-0000-4000-8000-000000000001",
      turn: 1,
      question: "q",
      options: [
        { label: "はい", consequence: "x" },
        { label: "いいえ", consequence: "y" },
      ],
      recommended: 0,
    },
  ]);
  return `c-${ask!.seq}`;
}

test("a person at a terminal answers a card", () => {
  const box = projectBox();
  try {
    const card = seedCard(box);
    const result = answer(box.dir, "demo", card, "2", {}, human);
    assert.deepEqual(result, { card, option: 2, label: "いいえ" });
    const event = readEvents(box.dir, "demo").findLast((e) => e.kind === "card.answered")!;
    assert.equal(event.origin, "human");
    assert.equal(event.assurance, "tty");
    assert.match(event.cardSha256 as string, /^[0-9a-f]{64}$/);
  } finally {
    box.cleanup();
  }
});

test("agent markers and missing terminals get 13 and write nothing", () => {
  const box = projectBox();
  try {
    const card = seedCard(box);
    const before = readEvents(box.dir, "demo").length;
    for (const env of [
      { CLAUDE_SESSION_ID: "x" },
      { CLAUDECODE: "1" },
      { CLAUDE_CODE_SESSION_ID: "z" },
      { CASM_DEPTH: "1" },
      { CASM_PARENT: "codex:p" },
      { CODEX_THREAD_ID: "y" },
    ])
      assert.throws(
        () => answer(box.dir, "demo", card, "1", env, human),
        { exitCode: 13 },
        JSON.stringify(env),
      );
    assert.throws(() => answer(box.dir, "demo", card, "1", {}, { stdin: false, stderr: true }), {
      exitCode: 13,
    });
    assert.equal(readEvents(box.dir, "demo").length, before);
  } finally {
    box.cleanup();
  }
});

test("option numbers start at 1 and must be in range", () => {
  const box = projectBox();
  try {
    const card = seedCard(box);
    for (const option of ["0", "3", "-1", "1.5", "x"])
      assert.throws(
        () => answer(box.dir, "demo", card, option, {}, human),
        { exitCode: 2 },
        option,
      );
    assert.throws(() => answer(box.dir, "demo", "c-999", "1", {}, human), { exitCode: 2 });
    answer(box.dir, "demo", card, "1", {}, human);
    assert.throws(() => answer(box.dir, "demo", card, "2", {}, human), { exitCode: 2 });
  } finally {
    box.cleanup();
  }
});

test("a person answers in their own words, alone or beside an option", () => {
  const box = projectBox();
  try {
    const card = seedCard(box);
    assert.throws(() => answer(box.dir, "demo", card, null, {}, human), { exitCode: 2 });
    assert.throws(() => answer(box.dir, "demo", card, null, {}, human, " \n "), { exitCode: 2 });
    assert.throws(() => answer(box.dir, "demo", card, null, {}, human, "x".repeat(8001)), {
      exitCode: 2,
    });
    assert.throws(() => answer(box.dir, "demo", card, null, { CLAUDECODE: "1" }, human, "x"), {
      exitCode: 13,
    });
    assert.deepEqual(answer(box.dir, "demo", card, null, {}, human, "別の形で"), {
      card,
      option: null,
      label: null,
      text: "別の形で",
    });
    const event = readEvents(box.dir, "demo").findLast((e) => e.kind === "card.answered")!;
    assert.deepEqual([event.option, event.label, event.text], [undefined, undefined, "別の形で"]);
    const second = seedCard(box);
    assert.deepEqual(answer(box.dir, "demo", second, "2", {}, human, "補足"), {
      card: second,
      option: 2,
      label: "いいえ",
      text: "補足",
    });
  } finally {
    box.cleanup();
  }
});

test("the CLI takes the words after --, with or without a number", async () => {
  const box = projectBox();
  try {
    const card = seedCard(box);
    const usage = await cli(box.env, ["answer", "demo", card]);
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /usage: casm answer <project> <card> \[<number>\] \[-- <text\|->\]/);
    // No terminal here, so the person check refuses only after the words were read.
    const words = await cli(box.env, ["answer", "demo", card, "--", "別の形で"]);
    assert.equal(words.code, 13, words.stderr);
    const help = await cli(box.env, ["answer", "--help"]);
    assert.match(help.stdout, /casm answer my-app c-12 -- /);
  } finally {
    box.cleanup();
  }
});

test("two answers at once: only one wins", async () => {
  const box = projectBox();
  try {
    const card = seedCard(box);
    const module = new URL("../src/project/human.ts", import.meta.url).href;
    const run = (option: string) =>
      new Promise<number | null>((resolve) => {
        const script = `import { answer } from ${JSON.stringify(module)}; try { answer(${JSON.stringify(box.dir)}, "demo", ${JSON.stringify(card)}, ${JSON.stringify(option)}, {}, { stdin: true, stderr: true }); } catch (e) { process.exitCode = e.exitCode; }`;
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          env: box.env,
          stdio: "ignore",
        });
        child.once("close", resolve);
      });
    const codes = await Promise.all([run("1"), run("2")]);
    assert.deepEqual(codes.toSorted(), [0, 2]);
    assert.equal(readEvents(box.dir, "demo").filter((e) => e.kind === "card.answered").length, 1);
  } finally {
    box.cleanup();
  }
});

test("a closed thread's card is answered to the coordinator", () => {
  const box = projectBox();
  try {
    const card = seedCard(box);
    close(box.dir, "demo", T, undefined, {}, human);
    answer(box.dir, "demo", card, "1", {}, human);
    const relay = readEvents(box.dir, "demo").at(-1)!;
    assert.deepEqual(
      [relay.kind, relay.thread, relay.about, relay.card, relay.direct],
      ["card.relayed", "coord", T, card, true],
    );
    assert.throws(() => answer(box.dir, "demo", card, "1", {}, human), { exitCode: 2 });
  } finally {
    box.cleanup();
  }
});

test("send records origin", () => {
  const box = projectBox();
  try {
    seedCard(box);
    assert.equal(
      send(box.dir, "demo", T, "x", { CODEX_THREAD_ID: "y" }, human, false).from,
      "codex:y",
    );
    const piped = send(box.dir, "demo", T, "x", {}, { stdin: false, stderr: true }, true);
    assert.equal(piped.origin, "human");
    assert.equal(send(box.dir, "demo", T, "x", {}, noTty, false).origin, "agent");
    assert.equal(say(box.dir, "demo", "hi", {}, human, false).thread, "coord");
  } finally {
    box.cleanup();
  }
});

test("send to a done thread or coord is refused", () => {
  const box = projectBox();
  try {
    seedCard(box);
    assert.throws(() => send(box.dir, "demo", "coord", "x", {}, human, false), { exitCode: 2 });
    assert.throws(() => send(box.dir, "demo", "t-00000000", "x", {}, human, false), {
      exitCode: 2,
    });
    assert.throws(() => send(box.dir, "demo", T, "a\u001bb", {}, human, false), { exitCode: 2 });
    close(box.dir, "demo", T, "adopted", {}, human);
    assert.throws(() => send(box.dir, "demo", T, "x", {}, human, false), { exitCode: 2 });
    append(box.dir, "demo", {
      kind: "thread.failed",
      origin: "hub",
      thread: "t-11111111",
      reason: "x",
    });
  } finally {
    box.cleanup();
  }
});

test("close needs a human", async () => {
  const box = projectBox();
  try {
    seedCard(box);
    assert.throws(() => close(box.dir, "demo", T, undefined, { CLAUDECODE: "1" }, human), {
      exitCode: 13,
    });
    assert.throws(() => close(box.dir, "demo", "coord", undefined, {}, human), { exitCode: 2 });
    assert.throws(() => close(box.dir, "demo", T, "ok", {}, human), { exitCode: 2 });
    const out = await cli(box.env, ["thread", "close", "demo", T]);
    assert.equal(out.code, 13);
    const answerOut = await cli(box.env, ["answer", "demo", "c-2", "1"]);
    assert.equal(answerOut.code, 13);
    assert.equal(close(box.dir, "demo", T, "patched", {}, human).verdict, "patched");
  } finally {
    box.cleanup();
  }
});
