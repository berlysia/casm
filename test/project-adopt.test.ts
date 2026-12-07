import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { close } from "../src/project/human.ts";
import { readEvents } from "../src/project/store.ts";
import { newThread, threadView } from "../src/project/thread.ts";
import { human, projectBox, settle } from "./project-helpers.ts";

// The worker's turn commit and the merge both need an identity; the test machine may have none.
const IDENTITY = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
Object.assign(process.env, IDENTITY);
const git = (repo: string, args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

async function writingThread(box: ReturnType<typeof projectBox>): Promise<string> {
  box.setResult("done");
  const created = await newThread(
    box.dir,
    { ...box.env, ...IDENTITY, FAKE_WRITE: "out.txt" },
    {
      project: "demo",
      agent: "codex",
      brief: "書いて",
      origin: "human",
      mode: "worktree",
    },
  );
  await settle(box.dir);
  return created.thread;
}

test("close --merge merges the thread's branch with --no-ff, then closes as adopted", async () => {
  const box = projectBox();
  try {
    const thread = await writingThread(box);
    const before = git(box.repo, ["rev-parse", "HEAD"]);
    const event = close(box.dir, "demo", thread, "adopted", {}, human, { merge: true });
    const merged = event.merged as { branch: string; into: string; commit: string };
    assert.match(merged.branch, /^casm\/[0-9a-f]{8}$/);
    assert.equal(git(box.repo, ["rev-parse", "HEAD"]), merged.commit);
    assert.equal(git(box.repo, ["rev-parse", "HEAD^1"]), before);
    assert.ok(existsSync(join(box.repo, "out.txt")));
    assert.equal(threadView(box.dir, "demo", thread).state, "done");
    assert.equal(readEvents(box.dir, "demo").at(-1)!.verdict, "adopted");
  } finally {
    box.cleanup();
  }
});

test("close --merge refuses a dirty repository and other verdicts, and leaves the thread open", async () => {
  const box = projectBox();
  try {
    const thread = await writingThread(box);
    assert.throws(() => close(box.dir, "demo", thread, "patched", {}, human, { merge: true }), {
      exitCode: 2,
    });
    const tracked = git(box.repo, ["ls-files"]).split("\n")[0]!;
    writeFileSync(join(box.repo, tracked), "changed\n");
    const before = git(box.repo, ["rev-parse", "HEAD"]);
    assert.throws(() => close(box.dir, "demo", thread, "adopted", {}, human, { merge: true }), {
      exitCode: 2,
      message: /uncommitted changes/,
    });
    assert.equal(git(box.repo, ["rev-parse", "HEAD"]), before);
    assert.notEqual(threadView(box.dir, "demo", thread).state, "done");
  } finally {
    box.cleanup();
  }
});

test("a conflicting merge is undone and the thread stays open", async () => {
  const box = projectBox();
  try {
    const thread = await writingThread(box);
    writeFileSync(join(box.repo, "out.txt"), "other\n");
    git(box.repo, ["add", "out.txt"]);
    git(box.repo, [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qm",
      "other",
    ]);
    const before = git(box.repo, ["rev-parse", "HEAD"]);
    assert.throws(() => close(box.dir, "demo", thread, "adopted", {}, human, { merge: true }), {
      exitCode: 1,
      message: /failed and was undone/,
    });
    assert.equal(git(box.repo, ["rev-parse", "HEAD"]), before);
    assert.equal(git(box.repo, ["status", "--porcelain", "--untracked-files=no"]), "");
    assert.notEqual(threadView(box.dir, "demo", thread).state, "done");
  } finally {
    box.cleanup();
  }
});
