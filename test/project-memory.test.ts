import assert from "node:assert/strict";
import { readFileSync, symlinkSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { putByPerson } from "../src/project/files.ts";
import { recordAnswer } from "../src/project/human.ts";
import { runHub } from "../src/project/hub.ts";
import { cardsOf } from "../src/project/derive.ts";
import {
  deleteTopic,
  processProposals,
  indexHead,
  indexText,
  memoryDir,
  memoryHead,
  topicBody,
  writeByPerson,
} from "../src/project/memory.ts";
import { threadText } from "../src/project/render.ts";
import { append, archiveProject, projectReadable, readEvents } from "../src/project/store.ts";
import { allThreads, newThread } from "../src/project/thread.ts";
import { cli } from "./helpers.ts";
import { hubOnce, projectBox, settle } from "./project-helpers.ts";

const line = (value: object): string => `@casm ${JSON.stringify(value)}`;
const propose = (topic: string, text: string) =>
  line({ kind: "memory.propose", topic, op: "replace", text, why: "残す" });
const kinds = (box: ReturnType<typeof projectBox>, kind: string) =>
  readEvents(box.dir, "demo").filter((e) => e.kind === kind);

test("a thread's proposal is written without being accepted", async () => {
  const box = projectBox();
  try {
    box.setResult(propose("build", "# ビルド\npnpm build を使う"));
    await newThread(box.dir, box.env, {
      project: "demo",
      agent: "claude",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await settle(box.dir);
    const [proposed] = kinds(box, "memory.proposed");
    assert.equal(proposed?.tainted, false);
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    assert.equal(topicBody(box.dir, "demo", "build"), "# ビルド\npnpm build を使う\n");
    assert.match(indexText(box.dir, "demo")!, /- \[build\]\(topics\/build\.md\) — ビルド/);
    const raw = readFileSync(join(memoryDir(box.dir, "demo"), "topics", "build.md"), "utf8");
    assert.match(raw, /^<!-- source: seq=\d+ thread=t-[0-9a-f]{8} -->/);
    const [applied] = kinds(box, "memory.applied");
    assert.equal(applied?.proposal, proposed!.seq);
    assert.equal(applied?.previous, undefined);
    assert.equal(kinds(box, "ask").length, 0);
  } finally {
    box.cleanup();
  }
});

test("a tainted proposal is written with its mark, keeps what it replaced, and retires an old card", async () => {
  const box = projectBox();
  try {
    writeByPerson(box.dir, "demo", { topic: "web", op: "replace", text: "人が書いた" });
    const proposed = append(box.dir, "demo", {
      kind: "memory.proposed",
      origin: "agent",
      thread: "coord",
      topic: "web",
      op: "replace",
      text: "外で読んだ",
      why: "w",
      tainted: true,
    });
    // A card an earlier hub raised for the proposal (no irreversible field).
    append(box.dir, "demo", {
      kind: "ask",
      origin: "hub",
      thread: "coord",
      about: proposed.seq,
      question: "入れますか",
      options: [
        { label: "入れる", consequence: "a" },
        { label: "入れない", consequence: "b" },
      ],
      recommended: null,
    });
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    assert.equal(topicBody(box.dir, "demo", "web"), "外で読んだ\n");
    const raw = readFileSync(join(memoryDir(box.dir, "demo"), "topics", "web.md"), "utf8");
    assert.match(raw, /^<!-- source: seq=\d+ thread=coord tainted person -->/);
    const applied = kinds(box, "memory.applied").at(-1)!;
    assert.equal(applied.tainted, true);
    assert.equal(applied.previous, "人が書いた\n");
    const card = allThreads(box.dir, "demo")
      .find((v) => v.thread === "coord")!
      .cards.find((c) => c.about === proposed.seq)!;
    assert.equal(card.withdrawn, applied.seq);
    assert.equal(card.irreversible, true);
  } finally {
    box.cleanup();
  }
});

test("the memory index heads every wake, and limits hold", async () => {
  const box = projectBox();
  try {
    writeByPerson(box.dir, "demo", { topic: "rules", op: "replace", text: "# 決まり\n短く書く" });
    assert.throws(
      () => writeByPerson(box.dir, "demo", { topic: "big", op: "replace", text: "x".repeat(5000) }),
      { exitCode: 2 },
    );
    assert.throws(
      () => writeByPerson(box.dir, "demo", { topic: "../x", op: "replace", text: "x" }),
      { exitCode: 2 },
    );
    box.setResult("ok");
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await settle(box.dir);
    append(box.dir, "demo", {
      kind: "message",
      origin: "human",
      thread: created.thread,
      text: "続けて",
    });
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const body = box.logs().at(-1)!.args.at(-1)!;
    assert.match(body, /プロジェクトの記憶の索引/);
    assert.match(body, /^> - \[rules\]/m);
  } finally {
    box.cleanup();
  }
});

test("an index over the limit is cut at a line and names the topics left out", () => {
  const box = projectBox();
  try {
    const description = "説明".repeat(60);
    for (let n = 0; n < 30; n += 1)
      writeByPerson(box.dir, "demo", {
        topic: `topic-${n}`,
        op: "replace",
        text: "x",
        description,
      });
    const index = indexText(box.dir, "demo")!;
    assert.ok(Buffer.byteLength(index, "utf8") > 4096);
    const { shown, omitted } = indexHead(index);
    assert.ok(omitted.length > 0);
    assert.deepEqual([...shown, ...omitted], index.replace(/\n+$/, "").split("\n"));
    assert.ok(Buffer.byteLength(shown.join("\n") + "\n", "utf8") <= 4096);

    const thread = memoryHead(box.dir, "demo")!;
    const quoted = thread.split("\n").filter((text) => text.startsWith("> "));
    assert.deepEqual(quoted, shown.map((text) => `> ${text}`));
    // Every quoted entry is whole.
    for (const text of quoted.slice(1)) assert.ok(text.endsWith(description), text);
    const missing = omitted.map((text) => /^- \[([^\]]+)\]/.exec(text)![1]);
    assert.ok(missing.includes("topic-29"));
    assert.ok(
      thread.includes(`${missing.length} 件が上に載っていない: ${missing.join(", ")}。`),
      thread,
    );
    // Workers cannot open the memory directory, so the head points to memory.read, not a path.
    assert.ok(!thread.includes(memoryDir(box.dir, "demo")), thread);
    assert.match(thread, /上に載っていない topic も memory\.read で本文を取り寄せられる/);
    assert.match(thread, /\{"kind":"memory\.read","topic":"slug"\}/);
    assert.match(thread, /記憶の整理は調整役が引き受ける/);
    assert.match(memoryHead(box.dir, "demo", "coordinator")!, /調整役は記憶の整理/);

    const small = projectBox();
    try {
      writeByPerson(small.dir, "demo", { topic: "rules", op: "replace", text: "# 決まり" });
      const head = memoryHead(small.dir, "demo")!;
      assert.doesNotMatch(head, /載っていない/);
      assert.match(head, /^> - \[rules\]/m);
    } finally {
      small.cleanup();
    }
  } finally {
    box.cleanup();
  }
});

test("the shelf takes a person's file and lists it in the inbox data", async () => {
  const box = projectBox();
  try {
    const source = join(box.root, "note.txt");
    writeFileSync(source, "memo\n");
    const event = append(box.dir, "demo", putByPerson(box.dir, "demo", "notes/a.txt", source));
    assert.equal(event.path, "human/notes/a.txt");
    assert.throws(() => putByPerson(box.dir, "demo", "../escape", source), { exitCode: 2 });
  } finally {
    box.cleanup();
  }
});

test("opencode and agy workers see only the memory and shelf of their project", () => {
  const box = projectBox();
  try {
    assert.deepEqual(projectReadable(box.dir, { name: "demo" }), []);
    writeByPerson(box.dir, "demo", { topic: "a", op: "replace", text: "x" });
    assert.deepEqual(projectReadable(box.dir, { name: "demo" }), [memoryDir(box.dir, "demo")]);
    assert.deepEqual(projectReadable(box.dir, null), []);
  } finally {
    box.cleanup();
  }
});

test("deleting a topic rebuilds the index, retires pending proposals and withdraws their old cards", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  const proof = { assurance: "tty" } as const;
  for (const topic of ["rules", "rules-more"])
    writeByPerson(dir, "demo", {
      topic,
      op: "replace",
      text: "# " + topic,
      description: "保存する説明",
    });
  for (const topic of ["../rules", "Bad", "missing"])
    assert.throws(() => deleteTopic(dir, "demo", topic, proof), { exitCode: 2 });
  const addProposal = (topic: string, tainted: boolean) =>
    append(dir, "demo", {
      kind: "memory.proposed",
      origin: "agent",
      thread: "t-00000001",
      topic,
      op: "append",
      text: "proposal",
      tainted,
      why: "test",
    });
  const first = addProposal("rules", true);
  const second = addProposal("rules", false);
  // A card an earlier hub raised for a tainted proposal.
  append(dir, "demo", {
    kind: "ask",
    origin: "hub",
    thread: "coord",
    about: first.seq,
    question: "入れますか",
    options: [
      { label: "入れる", consequence: "a" },
      { label: "入れない", consequence: "b" },
    ],
    recommended: null,
  });
  const deleted = deleteTopic(dir, "demo", "rules", proof);
  assert.equal(deleted.kind, "memory.deleted");
  assert.equal(deleted.origin, "human");
  assert.equal(deleted.topic, "rules");
  assert.equal(deleted.previous, "# rules\n");
  assert.equal(deleted.description, "保存する説明");
  const other = addProposal("rules-more", true);
  processProposals(dir, "demo");
  assert.equal(topicBody(dir, "demo", "rules"), null);
  assert.equal(
    indexText(dir, "demo"),
    "# プロジェクトの記憶\n- [rules-more](topics/rules-more.md) — 保存する説明\n",
  );
  assert.deepEqual(
    kinds(box, "memory.rejected").map((e) => e.about),
    [first.seq, second.seq],
  );
  assert.equal(topicBody(dir, "demo", "rules-more"), "# rules-more\nproposal\n");
  assert.ok(kinds(box, "memory.applied").some((e) => e.proposal === other.seq));
  const cards = [...cardsOf(readEvents(dir, "demo")).values()];
  assert.ok(cards.find((c) => c.about === first.seq)?.withdrawn);
  archiveProject(dir, "demo", proof);
  assert.throws(() => deleteTopic(dir, "demo", "rules-more", proof), /archived/);
  assert.equal(topicBody(dir, "demo", "rules-more"), "# rules-more\nproposal\n");
  assert.equal(kinds(box, "memory.deleted").length, 1);
});

test("memory deletion refuses symlinked topics and parent directories", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  writeByPerson(dir, "demo", { topic: "safe", op: "replace", text: "keep" });
  const root = join(memoryDir(dir, "demo"), "topics");
  symlinkSync(join(root, "safe.md"), join(root, "alias.md"));
  assert.throws(
    () => deleteTopic(dir, "demo", "alias", { assurance: "tty" }),
    /Unsafe memory file/,
  );
  renameSync(root, root + "-original");
  symlinkSync(root + "-original", root);
  assert.throws(() => deleteTopic(dir, "demo", "safe", { assurance: "tty" }), /Unsafe directory/);
  assert.match(readFileSync(join(root + "-original", "safe.md"), "utf8"), /keep/);
  assert.equal(kinds(box, "memory.deleted").length, 0);
});

function memoryFixture(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  const agent = { origin: "agent", thread: "coord", why: "役目を終えた" } as const;
  return {
    box, dir,
    write: (topic: string, fields: Record<string, unknown> = {}) => append(dir, "demo", {
      ...agent, kind: "memory.proposed", topic, text: "# 予定\n本文", op: "replace", ...fields,
    }),
    remove: (topic: string, tainted = false) => append(dir, "demo", {
      ...agent, kind: "memory.delete.requested", topic, tainted,
    }),
    step: () => processProposals(dir, "demo"),
    cards: () => [...cardsOf(readEvents(dir, "demo")).values()],
  };
}

test("temporary deletion saves the full body and description and respects later writes", (t) => {
  const { box, dir, write, remove, step } = memoryFixture(t);
  write("first", { temporary: true, description: "整理用" });
  write("first", { op: "append", text: "追記" });
  const request = remove("first");
  write("first", { text: "新規" });
  write("last", { temporary: true });
  remove("last");
  step();
  step();
  assert.equal(kinds(box, "ask").length, 0);
  const deleted = kinds(box, "memory.deleted");
  assert.equal(deleted.length, 2);
  assert.equal(deleted[0]?.about, request.seq);
  assert.equal(deleted[0]?.previous, "# 予定\n本文\n追記\n");
  assert.equal(deleted[0]?.description, "整理用");
  assert.equal(topicBody(dir, "demo", "first"), "新規\n");
  assert.equal(topicBody(dir, "demo", "last"), null);
  assert.doesNotMatch(indexText(dir, "demo")!, /last/);
});

test("permanent writes cannot be downgraded and only explicit approval deletes", (t) => {
  const { box, dir, write, remove, step, cards } = memoryFixture(t);
  for (const op of ["replace", "append"]) {
    write(op);
    write(op, { op, temporary: true });
    remove(op);
  }
  step();
  step();
  assert.equal(cards().length, 2);
  for (const card of cards()) {
    assert.equal(card.irreversible, true);
    assert.match(card.question, /(replace|append).*\n.*役目を終えた\n.*予定/);
    assert.deepEqual(card.options.map((o) => o.label), ["削除する", "残す"]);
  }
  recordAnswer(dir, "demo", cards()[0]!.card, "1", { assurance: "tty" });
  recordAnswer(dir, "demo", cards()[1]!.card, "2", { assurance: "tty" });
  step();
  assert.equal(topicBody(dir, "demo", "replace"), null);
  assert.ok(topicBody(dir, "demo", "append"));
  assert.equal(kinds(box, "memory.rejected")[0]?.reason, "declined");
  assert.equal(kinds(box, "memory.deleted")[0]?.previous, "# 予定\n本文\n");
});

test("updates invalidate deletion approval and personal deletion retires unanswered cards", (t) => {
  const { box, dir, write, remove, step, cards } = memoryFixture(t);
  write("old");
  remove("old");
  write("other");
  remove("other");
  step();
  recordAnswer(dir, "demo", cards()[0]!.card, "1", { assurance: "tty" });
  // Change just the body without adding a pending proposal or advancing generation.
  const path = join(memoryDir(dir, "demo"), "topics", "old.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("# 予定\n本文", "更新"));
  deleteTopic(dir, "demo", "other", { assurance: "tty" });
  assert.ok(cards()[1]?.withdrawn);
  step();
  step();
  assert.equal(topicBody(dir, "demo", "old"), "更新\n");
  assert.ok(kinds(box, "memory.rejected").some((e) => e.reason === "topic changed"));
});

test("personal and tainted deletions are refused before asking, even for temporary notes", (t) => {
  const { box, dir, write, remove, step, cards } = memoryFixture(t);
  write("personal", { temporary: true });
  write("outside", { temporary: true, tainted: true });
  step();
  writeByPerson(dir, "demo", { topic: "personal", op: "append", text: "本人" });
  remove("personal");
  remove("outside", true);
  step();
  assert.deepEqual(kinds(box, "memory.rejected").map((e) => e.reason), ["written by person", "tainted"]);
  assert.equal(cards().length, 0);
  assert.ok(topicBody(dir, "demo", "personal"));
  assert.ok(topicBody(dir, "demo", "outside"));
});

test("index keeps permanent topics first, including promoted notes, and warns at 50", (t) => {
  const { dir, write, remove, step, cards } = memoryFixture(t);
  write("tmp", { temporary: true });
  write("promoted", { temporary: true });
  write("fixed");
  write("promoted", { temporary: false });
  remove("promoted");
  step();
  assert.equal(cards().length, 1);
  const index = indexText(dir, "demo")!;
  assert.match(index, /\[promoted\][\s\S]*\[tmp\]/);
  assert.match(index, /\[fixed\][\s\S]*\[tmp\]/);
  for (let i = 3; i < 50; i++) {
    if (i === 49) assert.doesNotMatch(memoryHead(dir, "demo")!, /記憶の整理/);
    writeByPerson(dir, "demo", { topic: "x" + i, op: "replace", text: "x" });
  }
  const head = memoryHead(dir, "demo")!;
  assert.ok(head.includes(Buffer.byteLength(indexText(dir, "demo")!) + "/4096 バイト、50/64 件"));
  assert.match(head, /記憶の整理/);
  assert.doesNotMatch(head, /載っていない/);
});

test("byte warning starts at 3276 and a whole UTF-8 line fits exactly at 4096", (t) => {
  const { dir, write, step } = memoryFixture(t);
  write("size");
  step();
  const path = join(memoryDir(dir, "demo"), "MEMORY.md");
  for (const bytes of [3275, 3276, 4096]) {
    const index = "あ" + "x".repeat(bytes - 4) + "\n";
    writeFileSync(path, index);
    assert.equal(memoryHead(dir, "demo")!.includes("記憶の整理"), bytes >= 3276);
    assert.deepEqual(indexHead(index + "次\n"), bytes === 4096
      ? { shown: [index.trim()], omitted: ["次"] }
      : { shown: [index.trim(), "次"], omitted: [] });
  }
});

test("legacy topics stay protected even if their body mentions temporary", (t) => {
  const { dir, write, remove, step, cards } = memoryFixture(t);
  write("legacy");
  step();
  const path = join(memoryDir(dir, "demo"), "topics", "legacy.md");
  writeFileSync(path, "旧形式\n<!-- source: seq=9 thread=coord temporary -->\n");
  remove("legacy");
  step();
  assert.equal(cards().length, 1);
  assert.match(topicBody(dir, "demo", "legacy")!, /^旧形式/);
});

test("a coordinator's rejected write is addressed to it, not a worker", (t) => {
  const { box, write, step } = memoryFixture(t);
  write("size", { text: "x".repeat(4095) });
  write("size", { op: "append", text: "追記" });
  write("size", { op: "append", text: "追記", thread: "t-00000001" });
  step();
  const rejected = kinds(box, "memory.rejected");
  assert.deepEqual(rejected.map((e) => e.thread), ["coord", undefined]);
  assert.equal(rejected[0]?.reason, "topic over 4096 bytes");
});

test("personal authorship survives agent appends and replacements", (t) => {
  const { box, dir, write, remove, step, cards } = memoryFixture(t);
  const topic = "rules";
  writeByPerson(dir, "demo", { topic, op: "replace", text: "決定" });
  for (const op of ["append", "replace"]) {
    write(topic, { op, text: "変更", temporary: true });
    const request = remove(topic);
    step();
    const refusal = kinds(box, "memory.rejected").at(-1)!;
    assert.equal(refusal.about, request.seq);
    assert.equal(refusal.reason, "written by person");
    assert.match(topicBody(dir, "demo", topic)!, /変更/);
    assert.equal(cards().length, 0);
    const log = threadText([request, refusal]);
    assert.ok(log.includes("削除依頼 seq " + request.seq));
    assert.doesNotMatch(log, /提案 seq/);
  }
});

test("a single refusal read by its number still names the deletion request", async (t) => {
  const { box, dir, write, remove, step } = memoryFixture(t);
  append(dir, "demo", { kind: "thread.created", origin: "hub", thread: "coord", role: "coordinator" });
  writeByPerson(dir, "demo", { topic: "rules", op: "replace", text: "決定" });
  write("rules", { op: "append", text: "変更" });
  const request = remove("rules");
  step();
  const refusal = kinds(box, "memory.rejected").at(-1)!;
  assert.equal(refusal.about, request.seq);
  const one = await cli(box.env, ["thread", "read", "demo", "coord", "--seq", String(refusal.seq)]);
  assert.equal(one.code, 0, one.stderr);
  assert.ok(one.stdout.includes("削除依頼 seq " + request.seq), one.stdout);
  assert.doesNotMatch(one.stdout, /提案 seq/);
});

test("the external mark survives a clean append and still shows on the deletion card", (t) => {
  const { dir, write, remove, step, cards } = memoryFixture(t);
  write("external", { tainted: true });
  write("external", { op: "append", text: "追記", tainted: false });
  step();
  assert.match(
    readFileSync(join(memoryDir(dir, "demo"), "topics", "external.md"), "utf8"),
    /^<!-- source: seq=\d+ thread=coord tainted -->\n/,
  );
  remove("external");
  step();
  const card = cards().at(-1)!;
  assert.equal(card.tainted, true);
  assert.ok(card.question.includes("外部資料の参照あり"));
});

test("the hub rejects deletion by a worker or a non-agent even for temporary memory", (t) => {
  const { box, dir, write, step, cards } = memoryFixture(t);
  write("tmp", { temporary: true });
  for (const sender of [
    { thread: "t-00000001", origin: "agent" },
    { thread: "coord", origin: "hub" },
  ] as const) {
    const request = append(dir, "demo", {
      kind: "memory.delete.requested", ...sender, topic: "tmp", why: "整理",
    });
    step();
    const refusal = kinds(box, "memory.rejected").at(-1)!;
    assert.equal(refusal.about, request.seq);
    assert.equal(refusal.reason, "coordinator only");
    assert.ok(topicBody(dir, "demo", "tmp"));
    assert.equal(cards().length, 0);
  }
});

test("a clean deletion request shows the topic's external reference on the card", (t) => {
  const { write, remove, step, cards } = memoryFixture(t);
  for (const tainted of [true, false]) {
    const topic = tainted ? "external" : "local";
    write(topic, { tainted });
    remove(topic);
    step();
    const card = cards().at(-1)!;
    assert.equal(card.tainted, tainted);
    assert.equal(card.question.includes("外部資料の参照あり"), tainted);
  }
});
