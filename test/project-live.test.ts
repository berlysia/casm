import assert from "node:assert/strict";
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
