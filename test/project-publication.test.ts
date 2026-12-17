import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { resume } from "../src/run.ts";
import { readRecord, saveRecord } from "../src/state.ts";
import { snapshot } from "../src/worktree.ts";
import { snapshotLines } from "../src/project/ingest.ts";
import { describePlan } from "../src/project/types.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { git } from "./helpers.ts";

const line = (copy: object) => "@casm " + JSON.stringify(copy) + "\n";
const drafts = (text: string) => snapshotLines(text, { lines: 0, bytes: 0 }, new Map());

test("two turns publish the reviewed copy to a fake PR and merge", async (t) => {
  const first = "feat(export): 集計結果をファイルに保存する";
  const second = "docs(export): 保存先を例に示す";
  const w = await fixture(
    t,
    line({ kind: "commit", subject: first, why: "intent: 集計をやり直さずに結果を共有したい" }),
  );
  const subject = "feat(export): 集計結果を保存して共有できるようにする";
  const description =
    "集計結果は画面を閉じると消えていました。保存先を指定して後から共有できます。\n\n## 変換の順序\n\n1. 結果を保存できるようにする。\n2. 保存先の指定例を加える。\n\n## 見立てと確認\n\n模擬環境で保存を確認しました。実環境は未確認です。";
  const handle = readRecord(w.dir, w.casmId).aliases[0]!;
  w.setResult(
    line({
      kind: "commit",
      subject: second,
      why: "decision: 保存先を見つけやすくするため例に含める",
    }) +
      line({ kind: "pr", subject, description, why: "intent: 集計結果を後から共有したい" }) +
      line({ kind: "post", text: "private report" }) +
      line({ kind: "state", state: "review_ready" }),
  );
  await resume(handle, "example", 30, { ...w.env, FAKE_WRITE: "example.md" }, w.dir);
  const p = w.plan();
  assert.ok(describePlan(p).includes(description));
  assert.equal(p.message!.subject, subject);
  assert.equal(p.message!.description, description);
  w.approve(p.id);
  const record = readRecord(w.dir, w.casmId);
  record.copy!.description = "changed after approval";
  saveRecord(w.dir, record);
  w.run();
  assert.equal(w.view().state, "done");
  const log = git(w.repo, "log", "--format=%s%n%b", w.initial + "..origin/trunk");
  assert.ok(log.includes(first + "\nintent: 集計をやり直さずに結果を共有したい"));
  assert.ok(log.includes(second + "\ndecision: 保存先を見つけやすくするため例に含める"));
  assert.ok(log.includes(subject + "\nintent: 集計結果を後から共有したい"));
  const pr = JSON.parse(readFileSync(join(w.bare, "pull-7.json"), "utf8"));
  assert.equal(pr.title, subject);
  assert.equal(pr.body, description);
  if (process.env.CASM_SHOW_EXAMPLE) console.log(log, "\nPR\n" + pr.body);
});

test("split literal paths, keep unassigned files and snapshot malformed turns", async (t) => {
  const w = await fixture(t);
  const record = readRecord(w.dir, w.casmId);
  const dir = w.tree.path;
  for (const name of ["*.txt", "a.txt", "b.txt"]) writeFileSync(join(dir, name), name);
  snapshot(
    record,
    w.env,
    drafts(
      line({ kind: "commit", subject: "[app] Export", paths: ["*.txt"] }) +
        line({ kind: "commit", subject: "[app] Document", paths: ["a.txt"], why: "unstructured" }) +
        line({ kind: "commit", subject: "invalid", paths: ["../outside"] }),
    ),
  );
  assert.equal(record.worktree!.commits, 4);
  for (const [rev, name] of [
    ["HEAD~2", "*.txt"],
    ["HEAD~1", "a.txt"],
    ["HEAD", "b.txt"],
  ] as const)
    assert.equal(git(dir, "show", "--format=", "--name-only", rev), name);
  assert.equal(git(dir, "show", "-s", "--format=%s", "HEAD~2"), "[app] Export");
  assert.doesNotMatch(
    git(dir, "log", "-3", "--format=%B"),
    /unstructured|invalid|出力ファイルを追加/,
  );
  for (const text of [
    "@casm {",
    line({ kind: "commit", subject: "bad\ntitle" }),
    line({ kind: "commit", subject: "/home/local/x", why: "intent: token=private" }),
  ]) {
    writeFileSync(join(dir, "a.txt"), text);
    snapshot(record, w.env, drafts(text));
    assert.equal(git(dir, "status", "--porcelain"), "");
    assert.equal(git(dir, "show", "HEAD:a.txt"), text.trim());
  }
  const titles = git(dir, "log", "-3", "--format=%s").split("\n");
  assert.equal(new Set(titles).size, 3);
  assert.doesNotMatch(git(dir, "log", "-3", "--format=%B"), /private|home|intent:|bad/);
});

test("an edited PR is never merged under approval for another description", async (t) => {
  const w = await fixture(t);
  w.approve(w.plan().id);
  w.run({ WAIT_CHECKS: "1" });
  const file = join(w.bare, "pull-7.json");
  writeFileSync(
    file,
    JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), body: "edited" }),
  );
  w.run();
  assert.match(w.view().delivery?.reason ?? "", /概要/);
  assert.equal(git(w.repo, "--git-dir=" + w.bare, "rev-parse", "trunk"), w.initial);
});

test("live commit lines consume one slot even when echoed in the final answer", () => {
  const copy = { kind: "commit", subject: "[io] Keep existing labels" };
  const echo = JSON.stringify(copy);
  const live = Object.assign(new Map([[echo, 1]]), { deferred: [copy] });
  const budget = { lines: 19, bytes: 500 };
  const pr = {
    kind: "pr",
    subject: "Keep labels",
    description: "Mock only. Production unverified.",
  };
  assert.deepEqual(snapshotLines(line(copy) + line(pr) + line(copy), budget, live), [copy, pr]);
  assert.equal(budget.lines, 19);
});

test("clean base sync keeps the proposal, later worker edits require fresh copy", async (t) => {
  const proposal = { kind: "pr", subject: "[io] Keep labels", description: "## Tests\nMock only." };
  const w = await fixture(t, line(proposal));
  const old = w.plan();
  w.advance("other");
  const current = w.plan();
  assert.notEqual(old.head, current.head);
  assert.equal(current.message!.description, proposal.description);
  const record = readRecord(w.dir, w.casmId);
  writeFileSync(join(w.tree.path, "edit.txt"), "changed");
  snapshot(record, w.env);
  saveRecord(w.dir, record);
  assert.doesNotMatch(w.plan().message!.description, /Mock only/);
});
