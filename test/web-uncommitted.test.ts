import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { uncommittedCount } from "../src/project/web/diff.ts";

test("the worktree count includes new files and counts a staged and edited path once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "casm-count-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args]);
  git("init", "-q");
  assert.equal(await uncommittedCount(dir), 0);
  writeFileSync(join(dir, "file"), "first");
  git("add", "file");
  writeFileSync(join(dir, "file"), "next");
  writeFileSync(join(dir, "new\nfile"), "other");
  assert.equal(await uncommittedCount(dir), 2);
  assert.equal(await uncommittedCount(join(dir, "missing")), undefined);
});
