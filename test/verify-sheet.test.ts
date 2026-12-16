// The choice of scenes for the verify picture: only the scenes the branch changed, within the
// height limit that keeps the picture small and within the hub's limit for one PNG. The joining
// itself needs a browser and is covered by test/web-ui/verify-sheet.spec.ts.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FILE_BYTES } from "../src/project/files.ts";
import {
  changedScenes,
  heading,
  HEIGHT_LIMIT,
  planSheets,
  SHEET_BUDGET,
  type Sheet,
} from "./web-ui/verify-sheet.ts";

// Only bytes 16-23 of a PNG, its width and height, are read when planning.
const sheet = (name: string, bytes: number, changed = false, height = 100): Sheet => {
  const png = Buffer.alloc(Math.max(bytes, 24));
  png.writeUInt32BE(800, 16);
  png.writeUInt32BE(height, 20);
  return { name, png, changed };
};
const names = (sheets: Sheet[]) => sheets.map((one) => one.name);

test("the sheet budget leaves room under the hub's limit for one PNG", () => {
  assert.equal(FILE_BYTES, 8 * 1024 * 1024);
  assert.ok(SHEET_BUDGET < FILE_BYTES);
});

test("only the changed sheets are shown, in name order; the others are only named", () => {
  const plan = planSheets([
    sheet("a", 30),
    sheet("b", 30, true),
    sheet("c", 30),
    sheet("d", 30, true),
  ]);
  assert.deepEqual(names(plan.shown), ["b", "d"]);
  assert.deepEqual(plan.left, []);
  assert.deepEqual(names(plan.unchanged), ["a", "c"]);
  assert.equal(
    heading(plan),
    "この枝で変えた場面 2 個のうち 2 個を等倍で載せています（全 4 場面のテストは実行済み）",
  );
});

test("without changed scenes nothing is shown and the heading says so", () => {
  const plan = planSheets([sheet("a", 30), sheet("b", 30)]);
  assert.deepEqual(plan.shown, []);
  assert.deepEqual(names(plan.unchanged), ["a", "b"]);
  assert.equal(heading(plan), "この枝で変えた場面はありません（全 2 場面のテストは実行済み）");
});

test("changed sheets stop at the height limit and a shorter later one still fits", () => {
  assert.equal(HEIGHT_LIMIT, 4000);
  const { shown, left } = planSheets([
    sheet("a", 30, true, 2500),
    sheet("b", 30, true, 2000),
    sheet("c", 30, true, 1500),
    sheet("d", 30, true, 10),
  ]);
  assert.deepEqual(names(shown), ["a", "c"]);
  assert.deepEqual(names(left), ["b", "d"]);
});

test("a first changed sheet taller than the limit is still shown", () => {
  const { shown, left } = planSheets([sheet("tall", 30, true, 9000), sheet("x", 30, true, 10)]);
  assert.deepEqual(names(shown), ["tall"]);
  assert.deepEqual(names(left), ["x"]);
});

test("changed sheets past the byte budget are left out and a smaller one still fits", () => {
  const { shown, left } = planSheets(
    [sheet("a", 40, true), sheet("big", 50, true), sheet("c", 25, true)],
    { budget: 70 },
  );
  assert.deepEqual(names(shown), ["a", "c"]);
  assert.deepEqual(names(left), ["big"]);
});

test("a changed sheet that alone passes the byte budget is left out", () => {
  const { shown, left } = planSheets([sheet("huge", 100, true), sheet("a", 30, true)], {
    budget: 50,
  });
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
