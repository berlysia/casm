import assert from "node:assert/strict";
import { readFileSync, symlinkSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { putByPerson } from "../src/project/files.ts";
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
import { append, archiveProject, projectReadable, readEvents } from "../src/project/store.ts";
import { allThreads, newThread } from "../src/project/thread.ts";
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
    assert.match(raw, /^<!-- source: seq=\d+ thread=coord tainted -->/);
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
    assert.ok(thread.includes(join(memoryDir(box.dir, "demo"), "MEMORY.md")));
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
