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
import { SCENE_MAX, sceneBaseEnv, withSceneBase } from "../src/project/verify.ts";
import type { Event } from "../src/project/store.ts";
import {
  changedScenes,
  chooseScenes,
  heading,
  HEIGHT_LIMIT,
  planSceneShots,
  planSheets,
  SHEET_BUDGET,
  STAND_IN_SCENE,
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

const docs = {
  ...sheet("docs-project-scenes.ts", 30),
  extras: { "project-create-details.png": Buffer.of(1), "project-create-empty.png": Buffer.of(2) },
};
const unchanged = {
  ...sheet("unchanged-scenes.ts", 30),
  extras: { "unchanged-1440.png": Buffer.of(3), "unchanged-390.png": Buffer.of(4) },
};

test("separate PNGs keep requested pictures but skip ordinary unchanged sheets", () => {
  const { kept, left } = planSceneShots([docs, sheet("other-scenes.ts", 30), unchanged]);
  assert.deepEqual(Object.fromEntries(kept), { ...docs.extras, ...unchanged.extras });
  assert.deepEqual(left, []);
});

test("changed sheets take priority over requested PNGs even when sorted last", () => {
  const discard = sheet("discard-scenes.ts", 30, true);
  const { kept, left } = planSceneShots([docs, unchanged, discard]);
  assert.equal(kept.get("discard.png"), discard.png);
  assert.equal(kept.size, SCENE_MAX);
  assert.deepEqual(left, ["unchanged-390.png"]);
});

test("changed scenes with separate pictures keep those instead of their combined sheet", () => {
  const { kept, left } = planSceneShots([
    docs,
    sheet("discard-scenes.ts", 30, true),
    { ...unchanged, changed: true },
  ]);
  assert.deepEqual([...kept.keys()], [
    "discard.png",
    "unchanged-1440.png",
    "unchanged-390.png",
    "project-create-details.png",
  ]);
  assert.deepEqual(left, ["project-create-empty.png"]);
});

test("even changed scenes alone cannot overflow the separate PNG limit", () => {
  const sheets = Array.from({ length: SCENE_MAX + 1 }, (_, i) => sheet(i + "-scenes.ts", 30, true));
  const { kept, left } = planSceneShots(sheets);
  assert.equal(kept.size, SCENE_MAX);
  assert.deepEqual(left, [SCENE_MAX + ".png"]);
});

test("separate PNGs skip oversized pictures and still use the remaining byte budget", () => {
  const large = sheet("a-scenes.ts", FILE_BYTES, true);
  const { kept, left } = planSceneShots([
    sheet("huge-scenes.ts", FILE_BYTES + 1, true),
    large,
    sheet("b-scenes.ts", 30, true),
    { ...large, name: "c-scenes.ts" },
    sheet("d-scenes.ts", 30, true),
  ]);
  assert.deepEqual([...kept.keys()], ["a.png", "b.png", "d.png"]);
  assert.deepEqual(left, ["huge.png", "c.png"]);
});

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
    "この作業ブランチで変えた場面 2 個のうち 2 個を等倍で載せています（全 4 場面のテストは実行済み）",
  );
});

test("without changed scenes nothing is shown and the heading says so", () => {
  const plan = planSheets([sheet("a", 30), sheet("b", 30)]);
  assert.deepEqual(plan.shown, []);
  assert.deepEqual(names(plan.unchanged), ["a", "b"]);
  assert.equal(heading(plan), "この作業ブランチで変えた場面はありません（全 2 場面のテストは実行済み）");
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
  assert.deepEqual([...changedScenes(dir, all, {}).changed].toSorted(), [
    "b-scenes.ts",
    "d-scenes.ts",
  ]);
});

test("without a default ref no scene counts as changed", (t) => {
  const { dir, git } = repo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git("switch", "-qc", "work");
  writeFileSync(join(dir, "a-scenes.ts"), "a");
  git("add", ".");
  git("commit", "-qm", "one");
  assert.deepEqual([...changedScenes(dir, ["a-scenes.ts"], {}).changed], []);
  assert.deepEqual([...changedScenes(tmpdir(), ["a-scenes.ts"], {}).changed], []);
});

// The hub's approved checks run in a clone of the worktree or repository, checked out at the
// approved head or at its merge onto the default branch, as runVerify does.
test("an approved check in a clone still finds the scenes the branch changed", (t) => {
  const { dir, git } = repo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const all = ["a-scenes.ts", "b-scenes.ts", "c-scenes.ts"];
  for (const name of all) writeFileSync(join(dir, name), name);
  git("add", ".");
  git("commit", "-qm", "one");
  git("switch", "-qc", "work");
  writeFileSync(join(dir, "b-scenes.ts"), "b2");
  git("commit", "-qam", "mine");
  const head = git("rev-parse", "HEAD");
  // The default branch moves on after the branch was made; the hub merges the head onto it.
  git("switch", "-q", "main");
  writeFileSync(join(dir, "c-scenes.ts"), "c2");
  git("commit", "-qam", "upstream");
  const base = git("rev-parse", "HEAD");
  const tree = git("merge-tree", "--write-tree", base, head);
  const merged = git("commit-tree", tree, "-p", base, "-p", head, "-m", "m");
  git("switch", "-q", "work");
  const clone = (commit: string) => {
    const at = mkdtempSync(join(tmpdir(), "verify-clone-"));
    t.after(() => rmSync(at, { recursive: true, force: true }));
    git("clone", "-q", "--shared", "--no-checkout", "--", dir, at);
    execFileSync("git", ["checkout", "-q", "--detach", commit], { cwd: at });
    return at;
  };
  const started = (extra: object) =>
    ({ kind: "verify.started", seq: 1, approval: 7, ...extra }) as unknown as Event;
  const scenes = (at: string, env: NodeJS.ProcessEnv) => [...changedScenes(at, all, env).changed];

  const approvedHead = clone(head);
  // The clone's refs name the branch itself, so on its own it finds no change.
  assert.deepEqual(scenes(approvedHead, {}), []);
  assert.deepEqual(scenes(approvedHead, sceneBaseEnv(started({ commit: head }), dir)), [
    "b-scenes.ts",
  ]);

  const integrated = clone(merged);
  const env = sceneBaseEnv(started({ commit: merged, base, tree: "x" }), dir);
  assert.equal(env.CASM_VERIFY_BASE, base);
  assert.equal(env.PEDUM_VERIFY_BASE, base);
  assert.equal(env.PEDUM_VERIFY_REFS, dir);
  assert.deepEqual(scenes(integrated, env), ["b-scenes.ts"]);

  // Checks before approval run in the worktree itself and release checks take no picture.
  assert.deepEqual(sceneBaseEnv({ kind: "verify.started", seq: 1 } as unknown as Event, dir), {});
});

test("the compare values reach the check only while it runs, even when it fails", async () => {
  const keys = ["CASM_VERIFY_BASE", "CASM_VERIFY_REFS"] as const;
  const saved = keys.map((key) => process.env[key]);
  for (const key of keys) delete process.env[key];
  try {
    const approved = { kind: "verify.started", seq: 1, approval: 3, base: "b".repeat(40) };
    const seen = await withSceneBase(approved as unknown as Event, "/repo", async () =>
      keys.map((key) => process.env[key]),
    );
    assert.deepEqual(seen, ["b".repeat(40), "/repo"]);
    assert.deepEqual(keys.map((key) => process.env[key]), [undefined, undefined]);
    process.env.CASM_VERIFY_REFS = "/earlier";
    await assert.rejects(
      withSceneBase(approved as unknown as Event, "/repo", async () => {
        throw new Error("check failed");
      }),
      /check failed/,
    );
    assert.deepEqual(keys.map((key) => process.env[key]), [undefined, "/earlier"]);
    // A release check or a check before approval sets nothing.
    const release = { kind: "verify.started", seq: 2, about: "release:develop" };
    delete process.env.CASM_VERIFY_REFS;
    const none = await withSceneBase(release as unknown as Event, "/repo", async () =>
      keys.map((key) => process.env[key]),
    );
    assert.deepEqual(none, [undefined, undefined]);
  } finally {
    keys.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
  }
});

test("a branch that changes only screen files shows the stand-in scene", () => {
  const scenes = ["a-scenes.ts", STAND_IN_SCENE];
  const pick = (paths: string[]) => {
    const { changed, standIn } = chooseScenes(paths, "test/web-ui/", scenes);
    return { changed: [...changed], standIn };
  };
  assert.deepEqual(pick(["src/project/web/static/style.css"]), {
    changed: [STAND_IN_SCENE],
    standIn: STAND_IN_SCENE,
  });
  assert.deepEqual(pick(["src/project/web/client/Chat.tsx", "test/web-ui/a-scenes.ts"]), {
    changed: ["a-scenes.ts"],
    standIn: undefined,
  });
  assert.deepEqual(pick(["src/project/verify.ts", "a-scenes.ts"]), {
    changed: [],
    standIn: undefined,
  });
  assert.deepEqual(
    [...chooseScenes(["src/project/web/static/style.css"], "test/web-ui/", ["a-scenes.ts"]).changed],
    [],
  );
  const plan = planSheets([{ ...sheet(STAND_IN_SCENE, 30, true), standIn: true }, sheet("a", 30)]);
  assert.deepEqual(names(plan.shown), [STAND_IN_SCENE]);
  const { kept } = planSceneShots([docs, unchanged, ...plan.shown]);
  assert.ok(kept.has("conversation-clarity.png"));
  assert.equal(
    heading(plan),
    "この作業ブランチは場面を変えずに画面のファイルを変えたため、代表の場面を載せています（全 2 場面のテストは実行済み）",
  );
});
