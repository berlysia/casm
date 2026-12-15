// The choice of scenes for the verify picture: it must stay within the hub's limit for one PNG
// and show the scenes the branch changed first. The joining itself needs a browser and is
// covered by test/web-ui/verify-sheet.spec.ts.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FILE_BYTES } from "../src/project/files.ts";
import { changedScenes, planSheets, SHEET_BUDGET, type Sheet } from "./web-ui/verify-sheet.ts";

const sheet = (name: string, bytes: number, changed = false): Sheet => ({
  name,
  png: Buffer.alloc(bytes),
  changed,
});
const names = (sheets: Sheet[]) => sheets.map((one) => one.name);

test("the sheet budget leaves room under the hub's limit for one PNG", () => {
  assert.equal(FILE_BYTES, 8 * 1024 * 1024);
  assert.ok(SHEET_BUDGET < FILE_BYTES);
});

test("all sheets are shown in name order while they fit", () => {
  const { shown, left } = planSheets([sheet("a", 10), sheet("b", 10), sheet("c", 10)], 30);
  assert.deepEqual(names(shown), ["a", "b", "c"]);
  assert.deepEqual(left, []);
});

test("sheets past the budget are left out and the shown ones stay within it", () => {
  // Twenty sheets of about the size that made the picture pass 8 MiB.
  const sheets = Array.from({ length: 20 }, (_, i) =>
    sheet(`s${String(i).padStart(2, "0")}-scenes.ts`, 500_000),
  );
  const { shown, left } = planSheets(sheets);
  const bytes = shown.reduce((sum, one) => sum + one.png.length, 0);
  assert.ok(bytes <= SHEET_BUDGET);
  assert.equal(shown.length + left.length, 20);
  assert.ok(left.length > 0);
  assert.deepEqual(names(left), names(sheets).slice(shown.length));
});

test("changed scenes come first and a large sheet does not push out smaller ones", () => {
  const { shown, left } = planSheets(
    [sheet("a", 40), sheet("big", 50), sheet("c", 10), sheet("mine", 30, true)],
    90,
  );
  assert.deepEqual(names(shown), ["mine", "a", "c"]);
  assert.deepEqual(names(left), ["big"]);
});

test("a changed scene that alone passes the budget is left out", () => {
  const { shown, left } = planSheets([sheet("a", 10), sheet("huge", 100, true)], 50);
  assert.deepEqual(names(shown), ["a"]);
  assert.deepEqual(names(left), ["huge"]);
});

function repo(): { dir: string; git: (...args: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), "verify-sheet-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    }).trim();
  git("init", "-q", "-b", "main");
  return { dir, git };
}

test("changed scenes are counted from the newest default ref, not a stale local main", (t) => {
  const { dir, git } = repo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "a-scenes.ts"), "a");
  writeFileSync(join(dir, "b-scenes.ts"), "b");
  git("add", ".");
  git("commit", "-qm", "one");
  git("switch", "-qc", "work");
  // The default branch moved on and the work branch took it in; local main still lags.
  writeFileSync(join(dir, "c-scenes.ts"), "c");
  git("add", ".");
  git("commit", "-qm", "upstream");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(dir, "b-scenes.ts"), "b2");
  git("commit", "-qam", "mine");
  writeFileSync(join(dir, "d-scenes.ts"), "d");
  writeFileSync(join(dir, "e-scenes.ts"), "e");
  const all = ["a-scenes.ts", "b-scenes.ts", "c-scenes.ts", "d-scenes.ts"];
  assert.deepEqual([...changedScenes(dir, all)].toSorted(), ["b-scenes.ts", "d-scenes.ts"]);
});

test("without a default ref no scene counts as changed", (t) => {
  const { dir, git } = repo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git("switch", "-qc", "work");
  writeFileSync(join(dir, "a-scenes.ts"), "a");
  git("add", ".");
  git("commit", "-qm", "one");
  assert.deepEqual([...changedScenes(dir, ["a-scenes.ts"])], []);
  assert.deepEqual([...changedScenes(tmpdir(), ["a-scenes.ts"])], []);
});
