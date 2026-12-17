import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shelfBytes } from "../src/project/files.ts";
import { BYTE_LIMIT } from "../src/project/protocol.ts";
import { IDENTITY, git } from "./helpers.ts";
import { test } from "node:test";
import { sleep } from "../src/proc.ts";
import { readEvents } from "../src/project/store.ts";
import { newThread, threadView } from "../src/project/thread.ts";
import { projectBox, settle } from "./project-helpers.ts";

const line = (value: object): string => `@casm ${JSON.stringify(value)}`;
const assistant = (...content: object[]) => ({ type: "assistant", message: { content } });
const text = (value: string) => ({ type: "text", text: value });
const kinds = (box: ReturnType<typeof projectBox>, kind: string) =>
  readEvents(box.dir, "demo").filter((e) => e.kind === kind);
const start = (box: ReturnType<typeof projectBox>) =>
  newThread(box.dir, box.env, {
    project: "demo",
    agent: "claude",
    brief: "x",
    origin: "human",
    mode: "read-only",
  });

test("lines are taken while the turn runs, and not twice at the end", async () => {
  const progress = line({ kind: "progress", items: [{ text: "読む", status: "doing" }] });
  const post = line({ kind: "post", text: "途中" });
  const box = projectBox({
    FAKE_EVENTS: JSON.stringify([assistant(text(`${progress}\n${post}`))]),
    FAKE_RESULT_DELAY_MS: "1500",
  });
  try {
    box.setResult(`${post}\n${line({ kind: "post", text: "最後" })}`);
    const created = await start(box);
    const deadline = Date.now() + 5000;
    while (kinds(box, "progress").length === 0 && Date.now() < deadline) await sleep(20);
    assert.equal(threadView(box.dir, "demo", created.thread).state, "working");
    assert.equal(kinds(box, "progress").length, 1);
    await settle(box.dir);
    assert.deepEqual(
      kinds(box, "post").map((e) => e.text),
      ["途中", "最後"],
    );
  } finally {
    box.cleanup();
  }
});

test("Claude live post and ask with trailing spaces are not repeated by the final answer", async (t) => {
  const post = line({ kind: "post", text: "途中" });
  const ask = line({
    kind: "ask",
    question: "どちらですか",
    options: [
      { label: "A", consequence: "進む" },
      { label: "B", consequence: "止まる" },
    ],
    recommended: 0,
  });
  const box = projectBox({
    FAKE_EVENTS: JSON.stringify([assistant(text(post + "  \n" + ask + " \t"))]),
  });
  t.after(box.cleanup);
  box.setResult(post + "\n" + ask.replace("@casm ", "@pedum  "));
  await start(box);
  await settle(box.dir);
  assert.equal(kinds(box, "post").length, 1);
  assert.equal(kinds(box, "ask").length, 1);
  assert.equal(kinds(box, "protocol.rejected").length, 0);
});

test("the line budget counts live and final lines together", async () => {
  const live = Array.from({ length: 15 }, (_, i) => line({ kind: "post", text: `live ${i}` }));
  const final = Array.from({ length: 10 }, (_, i) => line({ kind: "post", text: `end ${i}` }));
  const box = projectBox({ FAKE_EVENTS: JSON.stringify([assistant(text(live.join("\n")))]) });
  try {
    box.setResult(final.join("\n"));
    await start(box);
    await settle(box.dir);
    assert.equal(kinds(box, "post").length, 20);
    assert.equal(kinds(box, "protocol.rejected").length, 5);
  } finally {
    box.cleanup();
  }
});

test("lines after a web read are tainted, lines before are not", async () => {
  const box = projectBox({
    FAKE_EVENTS: JSON.stringify([
      assistant(text(line({ kind: "post", text: "前" }))),
      assistant({ type: "tool_use", name: "WebFetch", input: { url: "https://example.com" } }),
      assistant(text(line({ kind: "post", text: "後" }))),
    ]),
  });
  try {
    box.setResult("ok");
    await start(box);
    await settle(box.dir);
    assert.deepEqual(
      kinds(box, "post").map((e) => [e.text, e.tainted]),
      [
        ["前", false],
        ["後", true],
      ],
    );
  } finally {
    box.cleanup();
  }
});

test("the turn's end records what read outside, its result, and no arguments", async () => {
  const box = projectBox({
    FAKE_EVENTS: JSON.stringify([
      assistant({
        type: "tool_use",
        id: "u1",
        name: "Bash",
        input: { command: "gh auth status && gh run list --workflow ci.yml --repo o/secret-repo" },
      }),
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "u1", is_error: true }] },
      },
      assistant(text(line({ kind: "post", text: "後" }))),
    ]),
  });
  try {
    box.setResult("ok");
    const { thread } = await start(box);
    await settle(box.dir);
    const [finished] = kinds(box, "turn.finished");
    assert.equal(finished?.taintSource, "direct");
    const basis = finished?.taintBasis as { calls: { calls: string[]; outcome: string }[] };
    assert.deepEqual(
      basis.calls.map((call) => [call.calls, call.outcome]),
      [[["gh auth status", "gh run list …"], "error"]],
    );
    assert.ok(!JSON.stringify(readEvents(box.dir, "demo")).includes("secret-repo"));
    const view = threadView(box.dir, "demo", thread);
    assert.equal(view.directTaints?.length, 1);
  } finally {
    box.cleanup();
  }
});

test("live puts use the turn snapshot once, including a put absent from the final result", async () => {
  const put = line({ kind: "file.put", path: "result.txt", from: "new.txt" });
  const other = line({ kind: "file.put", path: "other.txt", from: "new.txt" });
  const post = line({ kind: "post", text: "途中" });
  const box = projectBox({
    ...IDENTITY,
    FAKE_WRITE: "new.txt",
    FAKE_EVENTS: JSON.stringify([
      assistant(text([put, other, post].join("\n"))),
      assistant({ type: "tool_use", name: "WebFetch", input: { url: "https://example.com" } }),
    ]),
    FAKE_RESULT_DELAY_MS: "1000",
  });
  try {
    const result = [put, ...Array<string>(17).fill(line({ kind: "post", text: "後" }))].join("\n");
    box.setResult(result);
    const { thread } = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "claude",
      brief: "書いて",
      origin: "human",
      mode: "worktree",
    });
    const deadline = Date.now() + 5000;
    while (!kinds(box, "post").length && Date.now() < deadline) await sleep(20);
    assert.equal(kinds(box, "post").length, 1);
    assert.equal(kinds(box, "file.put").length, 0);
    assert.equal(kinds(box, "protocol.rejected").length, 0);
    await settle(box.dir);
    assert.equal(kinds(box, "protocol.rejected").length, 0);
    assert.equal(kinds(box, "post").length, 18);
    const puts = kinds(box, "file.put");
    assert.deepEqual(
      puts.map((e) => e.path),
      [`${thread}/result.txt`, `${thread}/other.txt`],
    );
    for (const event of puts) {
      assert.equal(event.tainted, true);
      assert.equal(shelfBytes(box.dir, "demo", String(event.path))?.toString(), result + "\n");
    }
  } finally {
    box.cleanup();
  }
});

test("snapshot puts reject missing files and symlinks", async () => {
  const puts = ["missing", "link", "../outside"].map((from) =>
    line({ kind: "file.put", path: from, from }),
  );
  const box = projectBox({
    ...IDENTITY,
    FAKE_EVENTS: JSON.stringify([assistant(text(puts.join("\n")))]),
  });
  try {
    symlinkSync("../outside", join(box.repo, "link"));
    git(box.repo, "add", "link");
    git(box.repo, "commit", "-m", "link");
    box.setResult("ok");
    await newThread(box.dir, box.env, {
      project: "demo",
      agent: "claude",
      brief: "棚",
      origin: "human",
      mode: "worktree",
    });
    await settle(box.dir);
    assert.deepEqual(
      kinds(box, "protocol.rejected").map((e) => e.reason),
      ["not committed on the branch", "not a regular file", "bad path"],
    );
    assert.equal(kinds(box, "file.put").length, 0);
  } finally {
    box.cleanup();
  }
});

test("a retaken screenshot replaces the old blob and the live put counts toward the byte limit", async () => {
  const put = line({ kind: "file.put", path: "shot.png", from: "shot.png" });
  const box = projectBox({
    ...IDENTITY,
    FAKE_WRITE: "shot.png",
    FAKE_EVENTS: JSON.stringify([assistant(text(put))]),
  });
  try {
    writeFileSync(join(box.repo, "shot.png"), "old screenshot");
    git(box.repo, "add", "shot.png");
    git(box.repo, "commit", "-m", "old screenshot");
    const post = line({ kind: "post", text: "new" });
    const padding = " ".repeat(BYTE_LIMIT - Buffer.byteLength(put + post));
    const result = [put, post.replace("{", "{" + padding), post].join("\n");
    box.setResult(result);
    const { thread } = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "claude",
      brief: "撮り直し",
      origin: "human",
      mode: "worktree",
    });
    await settle(box.dir);
    assert.equal(kinds(box, "file.put").length, 1);
    assert.equal(kinds(box, "post").length, 1);
    assert.deepEqual(
      kinds(box, "protocol.rejected").map((e) => e.reason),
      [`more than ${BYTE_LIMIT} bytes in one turn`],
    );
    assert.ok(
      shelfBytes(box.dir, "demo", `${thread}/shot.png`)?.equals(Buffer.from(result + "\n")),
    );
  } finally {
    box.cleanup();
  }
});
