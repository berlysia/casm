import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { shelfBytes } from "../src/project/files.ts";
import { readEvents } from "../src/project/store.ts";
import { newThread, threadView } from "../src/project/thread.ts";
import { resume } from "../src/run.ts";
import { readRecord } from "../src/state.ts";
import { snapshot } from "../src/worktree.ts";
import { git, IDENTITY } from "./helpers.ts";
import { projectBox, settle } from "./project-helpers.ts";

async function setup(t: TestContext) {
  const box = projectBox(IDENTITY);
  t.after(box.cleanup);
  box.setResult("ready");
  const { handle, thread, casmId } = await newThread(box.dir, box.env, {
    project: "demo",
    agent: "claude",
    mode: "worktree",
    origin: "human",
    brief: "調査",
  });
  await settle(box.dir);
  const record = readRecord(box.dir, casmId);
  const tree = record.worktree!;
  const outbox = join(tree.path, ".casm-outbox");
  const events = () => readEvents(box.dir, "demo");
  return { ...box, handle, thread, record, tree, outbox, events };
}

const put = (name: string, path = "note.txt") =>
  "@casm " + JSON.stringify({ kind: "file.put", path, from: ".casm-outbox/" + name });

test("a live outbox put and its echo publish once, with no commit or leftover files", async (t) => {
  const w = await setup(t);
  mkdirSync(join(w.outbox, "notes"), { recursive: true });
  writeFileSync(join(w.outbox, "extra.txt"), "not requested");
  const line = put("notes/report.md");
  w.setResult(
    line +
      '\n@casm {"kind":"state","state":"review_ready","finding":"判明","evidence":"確認","unchecked":"なし","next":"なし"}',
  );
  const record = await resume(
    w.handle,
    "報告",
    30,
    {
      ...w.env,
      FAKE_WRITE: ".casm-outbox/notes/report.md",
      FAKE_EVENTS: JSON.stringify([
        { type: "assistant", message: { content: [{ type: "text", text: line }] } },
      ]),
    },
    w.dir,
  );
  assert.equal(record.worktree!.error, null);
  assert.equal(record.worktree!.commits, 0);
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), w.tree.base);
  assert.equal(git(w.tree.path, "status", "--porcelain"), "");
  assert.equal(existsSync(w.outbox), false);
  assert.deepEqual(
    w
      .events()
      .filter((e) => e.kind === "file.put")
      .map((e) => e.path),
    [w.thread + "/note.txt"],
  );
  assert.ok(
    shelfBytes(w.dir, "demo", w.thread + "/note.txt")
      ?.toString()
      .startsWith(line),
  );
  assert.equal(shelfBytes(w.dir, "demo", w.thread + "/extra.txt"), null);
  assert.ok(threadView(w.dir, "demo", w.thread).unchanged?.report);
});

test("invalid temporary inputs are rejected and only ordinary changes are committed", async (t) => {
  const w = await setup(t);
  mkdirSync(w.outbox);
  const outside = join(w.root, "outside");
  writeFileSync(outside, "outside");
  symlinkSync(outside, join(w.outbox, "link"));
  linkSync(outside, join(w.outbox, "hard"));
  writeFileSync(join(w.outbox, "valid"), "ok");
  writeFileSync(join(w.tree.path, "app.txt"), "code");
  w.setResult(
    [
      put("link"),
      put("hard"),
      put("../app.txt"),
      put("valid", "verify-1.png"),
      put("valid"),
      '@casm {"kind":"file.put","path":"app.txt","from":"app.txt"}',
    ].join("\n"),
  );
  const record = await resume(w.handle, "資料", 30, w.env, w.dir);
  assert.equal(record.worktree!.error, null);
  assert.equal(existsSync(w.outbox), false);
  assert.equal(readFileSync(outside, "utf8"), "outside");
  assert.equal(git(w.tree.path, "show", "--format=", "--name-only", "HEAD"), "app.txt");
  assert.equal(w.events().filter((e) => e.kind === "protocol.rejected").length, 4);
  assert.equal(shelfBytes(w.dir, "demo", w.thread + "/note.txt")?.toString(), "ok");
  assert.equal(shelfBytes(w.dir, "demo", w.thread + "/app.txt")?.toString(), "code");
});

test("without any puts, snapshot discards a symlink itself and leaves its target alone", async (t) => {
  const w = await setup(t);
  const outside = join(w.root, "notes");
  mkdirSync(outside);
  writeFileSync(join(outside, "report"), "keep");
  symlinkSync(outside, w.outbox);
  snapshot(w.record, w.env);
  assert.equal(w.tree.error, null);
  assert.equal(w.tree.commits, 0);
  assert.equal(existsSync(w.outbox), false);
  assert.equal(readFileSync(join(outside, "report"), "utf8"), "keep");
});

test("an existing tracked outbox name blocks collection without deleting project content", async (t) => {
  const w = await setup(t);
  mkdirSync(w.outbox);
  const file = join(w.outbox, "existing");
  writeFileSync(file, "project file");
  git(w.tree.path, "add", ".casm-outbox");
  snapshot(w.record, w.env);
  assert.match(w.tree.error ?? "", /tracked .casm-outbox/);
  assert.equal(w.tree.commits, 0);
  assert.equal(readFileSync(file, "utf8"), "project file");
});
