import assert from "node:assert/strict";
import { readFileSync, symlinkSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { putByPerson } from "../src/project/files.ts";
import { answer } from "../src/project/human.ts";
import { runHub } from "../src/project/hub.ts";
import { cardsOf } from "../src/project/derive.ts";
import {
  deleteTopic,
  processProposals,
  indexText,
  memoryDir,
  topicBody,
  writeByPerson,
} from "../src/project/memory.ts";
import { append, archiveProject, projectReadable, readEvents } from "../src/project/store.ts";
import { allThreads, newThread } from "../src/project/thread.ts";
import { human, hubOnce, projectBox, settle } from "./project-helpers.ts";

const line = (value: object): string => `@casm ${JSON.stringify(value)}`;
const propose = (topic: string, text: string) =>
  line({ kind: "memory.propose", topic, op: "replace", text, why: "残す" });
const kinds = (box: ReturnType<typeof projectBox>, kind: string) =>
  readEvents(box.dir, "demo").filter((e) => e.kind === kind);

test("a clean proposal can be accepted even during a marked coordinator turn", async () => {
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
    assert.equal(topicBody(box.dir, "demo", "build"), null);
    append(box.dir, "demo", {
      kind: "memory.accepted",
      origin: "agent",
      thread: "coord",
      proposal: proposed.seq,
      tainted: true,
    });
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    assert.equal(topicBody(box.dir, "demo", "build"), "# ビルド\npnpm build を使う\n");
    assert.match(indexText(box.dir, "demo")!, /- \[build\]\(topics\/build\.md\) — ビルド/);
    const raw = readFileSync(join(memoryDir(box.dir, "demo"), "topics", "build.md"), "utf8");
    assert.match(raw, /^<!-- source: seq=\d+ thread=t-[0-9a-f]{8} -->/);
    assert.equal(kinds(box, "memory.applied").length, 1);
  } finally {
    box.cleanup();
  }
});

test("a tainted proposal becomes a card and a no rejects it", async () => {
  const box = projectBox();
  try {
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
    append(box.dir, "demo", {
      kind: "memory.accepted",
      origin: "agent",
      thread: "coord",
      proposal: proposed.seq,
      tainted: false,
    });
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const card = allThreads(box.dir, "demo")
      .find((v) => v.thread === "coord")!
      .cards.find((c) => c.about === proposed.seq)!;
    assert.ok(card);
    assert.equal(card.recommended, null);
    answer(box.dir, "demo", card.card, "2", {}, human);
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    assert.equal(topicBody(box.dir, "demo", "web"), null);
    assert.equal(kinds(box, "memory.rejected")[0]!.reason, "declined");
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

test("deleting a topic rebuilds the index, retires pending proposals and withdraws their cards", (t) => {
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
  const other = addProposal("rules-more", true);
  processProposals(dir, "demo");
  append(dir, "demo", {
    kind: "memory.accepted",
    origin: "agent",
    thread: "coord",
    proposal: second.seq,
  });
  const deleted = deleteTopic(dir, "demo", "rules", proof);
  assert.equal(deleted.kind, "memory.deleted");
  assert.equal(deleted.origin, "human");
  assert.equal(deleted.topic, "rules");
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
  const cards = [...cardsOf(readEvents(dir, "demo")).values()];
  assert.ok(cards.find((c) => c.about === first.seq)?.withdrawn);
  assert.equal(cards.find((c) => c.about === other.seq)?.withdrawn, null);
  archiveProject(dir, "demo", proof);
  assert.throws(() => deleteTopic(dir, "demo", "rules-more", proof), /archived/);
  assert.equal(topicBody(dir, "demo", "rules-more"), "# rules-more\n");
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
