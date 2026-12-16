import { readRecord, saveRecord } from "../src/state.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publication, pullBody } from "../src/project/change-message.ts";
import { describePlan } from "../src/project/types.ts";
import { checkPolicy, policyOf, readConfig, setPolicy, setVerify } from "../src/project/store.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { startVerifies, verifyOf } from "../src/project/verify.ts";
import { git, until } from "./helpers.ts";

function direct(w: Awaited<ReturnType<typeof fixture>>, mode: "manual" | "auto" = "manual") {
  const config = readConfig(w.dir, "demo");
  const policy = policyOf(config);
  assert.throws(() => checkPolicy({ ...policy, delivery: { mode, route: "force" } }), /route/);
  setPolicy(
    w.dir,
    "demo",
    { ...policy, delivery: { mode, route: "direct" } },
    { assurance: "tty" },
    { ...config, policyRevision: config.policyRevision ?? 0 },
  );
  assert.equal(policyOf(readConfig(w.dir, "demo")).delivery.route, "direct");
}

test("repository title and PR template survive verbatim, without a template use the verification section", () => {
  const description =
    "### Motivation\nReaders need https://example.org/docs.\n### Validation\nMock only.";
  const copy = publication(
    {
      kind: "pr",
      subject: "[IO-1] Keep links stable",
      description,
      why: "intent(io): preserve bookmarks",
    },
    "unused",
    "t-123",
  );
  assert.equal(copy.subject, "[IO-1] Keep links stable");
  assert.equal(pullBody(copy, ""), description);
  assert.match(copy.body, /intent\(io\): preserve bookmarks/);
  const absent = publication(undefined, "docs: update links", "t-123");
  assert.equal(pullBody(absent, "未確認"), "docs: update links\n\n## 見立てと確認\n\n未確認");
  const unsafe = publication(
    {
      kind: "pr",
      subject: "/home/user/private",
      description: "token=example",
      why: "intent: /tmp/user/key",
    },
    "safe",
    "t-123",
  );
  assert.deepEqual(unsafe, { subject: "safe", description: "", body: "Casm-Thread: t-123" });
});

for (const mode of ["manual", "auto"] as const)
  test(
    "direct " + mode + " merges only the signed head, verifies remote and cleans up without gh",
    async (t) => {
      const w = await fixture(t);
      const old = w.plan();
      direct(w, mode);
      const p = w.plan();
      assert.notEqual(p.id, old.id);
      assert.match(describePlan(p), /直接 push  origin\/trunk/);
      if (mode === "manual") {
        assert.throws(() => w.approve(old.id), /納品案/);
        w.approve(p.id);
      }
      w.run();
      assert.equal(w.view().state, "done", JSON.stringify(w.events().at(-1)));
      const publishing = w.events().filter((e) => e.kind === "delivery.publishing");
      assert.equal(publishing.length, mode === "auto" ? 1 : 0);
      if (mode === "auto") {
        const approval = w.events().find((e) => e.kind === "delivery.approved")!;
        assert.equal(publishing[0]?.approval, approval.seq);
      }
      assert.equal(
        git(w.repo, "--git-dir=" + w.bare, "show", "-s", "--format=%P", "trunk"),
        w.initial + " " + p.head,
      );
      for (const ref of ["trunk", "trunk^2"]) {
        const log = git(w.repo, "--git-dir=" + w.bare, "show", "-s", "--format=%B", ref);
        assert.match(log, /^chore: out\.txt を(追加|統合)/);
        assert.ok(log.includes("Casm-Thread: " + w.thread));
      }
      assert.equal(existsSync(join(w.bare, "calls")), false);
      assert.equal(w.remote(), "");
      assert.equal(existsSync(w.tree.path), false);
      assert.equal(git(w.repo, "branch", "--list", p.branch), "");
      assert.equal(readFileSync(join(w.repo, ".gitkeep"), "utf8"), "dirty\n");
    },
  );

test("direct conflict after approval keeps both tips and asks the worker to resolve it", async (t) => {
  const w = await fixture(t);
  direct(w);
  const p = w.plan();
  w.approve(p.id);
  const approval = w.events().findLast((e) => e.kind === "delivery.approved")!;
  const tip = w.advance("out.txt");
  w.run();
  assert.equal(w.view().delivery?.stage, "conflict");
  // Nothing reaches the default branch, and the approved branch is not rewritten.
  assert.equal(git(w.repo, "--git-dir=" + w.bare, "rev-parse", "trunk"), tip);
  assert.equal(git(w.repo, "rev-parse", p.branch), p.head);
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), p.head);
  assert.equal(git(w.tree.path, "rev-parse", "MERGE_HEAD"), tip);
  assert.equal(w.remote(), "");
  const conflict = w.events().findLast((e) => e.kind === "delivery.progress")!;
  assert.equal(conflict.stage, "conflict");
  assert.equal(conflict.approval, approval.seq);
  const message = w.events().findLast((e) => e.kind === "message" && e.deliveryConflict)!;
  assert.equal(message.thread, w.thread);
  assert.match(String(message.text), /衝突を解消/);
  assert.ok(String(message.text).includes(p.head));
});

test("direct push rejection leaves source intact for another approval", async (t) => {
  const w = await fixture(t);
  direct(w);
  const p = w.plan();
  w.approve(p.id);
  writeFileSync(join(w.bare, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  w.run();
  assert.equal(w.view().delivery?.stage, "stopped");
  assert.equal(git(w.repo, "--git-dir=" + w.bare, "rev-parse", "trunk"), w.initial);
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), p.head);
});

test("PR reuses checks without plan comments and sets a contextual merge subject", async (t) => {
  const w = await fixture(t);
  w.approve(w.plan().id);
  w.run({ WAIT_CHECKS: "1" });
  w.run({ WAIT_CHECKS: "1" });
  w.run();
  const raw = readFileSync(join(w.bare, "calls"), "utf8");
  assert.doesNotMatch(raw, /casm plan|Deliver t-|"comment"/);
  const calls: string[][] = raw
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  const creates = calls.filter((c) => c[1] === "create");
  assert.equal(creates.length, 1);
  const create = creates[0]!;
  const subject = create[create.indexOf("--title") + 1];
  assert.match(subject!, /^chore: out\.txt を統合/);
  assert.match(create[create.indexOf("--body") + 1]!, /out.txt.*見立てと確認.*検査記録なし/s);
  const merge = calls.find((c) => c[1] === "merge")!;
  assert.equal(merge[merge.indexOf("--subject") + 1], subject);
});

test("direct integration preserves a concurrent non-conflicting advance", async (t) => {
  const w = await fixture(t);
  direct(w);
  const p = w.plan();
  w.approve(p.id);
  const tip = w.advance("other.txt");
  w.run();
  assert.equal(w.view().state, "done");
  assert.equal(git(w.repo, "rev-parse", "origin/trunk^1"), tip);
  assert.equal(git(w.repo, "rev-parse", "origin/trunk^2"), p.head);
  assert.equal(git(w.repo, "show", "origin/trunk:other.txt"), "upstream");
});

test("direct resumes after publication without duplicating the merge or calling gh", async (t) => {
  const w = await fixture(t);
  direct(w);
  const p = w.plan();
  w.approve(p.id);
  git(w.repo, "push", "origin", p.head + ":refs/heads/trunk");
  w.run();
  assert.equal(w.view().state, "done");
  assert.equal(git(w.repo, "rev-parse", "origin/trunk"), p.head);
  assert.equal(existsSync(w.tree.path), false);
  assert.equal(existsSync(join(w.bare, "calls")), false);
});

test("an unsigned change from PR to direct cannot reuse auto authorization", async (t) => {
  const w = await fixture(t);
  const config = readConfig(w.dir, "demo");
  setPolicy(
    w.dir,
    "demo",
    { ...policyOf(config), delivery: { mode: "auto" } },
    { assurance: "tty" },
    { ...config, policyRevision: config.policyRevision ?? 0 },
  );
  writeFileSync(
    join(w.dir, "projects", "demo", "project.json"),
    JSON.stringify({ ...readConfig(w.dir, "demo"), delivery: { mode: "auto", route: "direct" } }),
  );
  w.run();
  assert.match(String(w.events().at(-1)?.reason), /設定承認/);
  assert.equal(git(w.repo, "--git-dir=" + w.bare, "rev-parse", "trunk"), w.initial);
});

test("changing the route after approval returns the plan for review", async (t) => {
  const w = await fixture(t);
  direct(w);
  w.approve(w.plan().id);
  const config = readConfig(w.dir, "demo");
  setPolicy(
    w.dir,
    "demo",
    { ...policyOf(config), delivery: { mode: "manual", route: "pr" } },
    { assurance: "tty" },
    { ...config, policyRevision: config.policyRevision ?? 0 },
  );
  w.run();
  assert.equal(w.view().delivery?.stage, "review");
  assert.equal(git(w.repo, "--git-dir=" + w.bare, "rev-parse", "trunk"), w.initial);
  assert.equal(existsSync(join(w.bare, "calls")), false);
});

test("direct verifies the combined tree before publishing an advanced base", async (t) => {
  const w = await fixture(t);
  direct(w);
  const p = w.plan();
  const config = setVerify(w.dir, "demo", {
    command: ["node", "-e", "if (require('node:fs').existsSync('later')) process.exit(1)"],
  });
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 5000);
  w.approve(p.id);
  const tip = w.advance("later");
  w.run();
  await until(() => verifyOf(w.events(), w.thread)?.state === "failed", 5000);
  w.run();
  assert.equal(w.view().delivery?.stage, "review");
  assert.equal(git(w.repo, "--git-dir=" + w.bare, "rev-parse", "trunk"), tip);
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), p.head);
});

function editSharedFile(path: string, content: string) {
  writeFileSync(join(path, "shared"), content);
  git(path, "add", "shared");
  git(path, "commit", "-m", "edit shared");
}

for (const route of ["direct", "pr"])
  test(route + " rejects clean merges touching different lines of the same file", async (t) => {
    const w = await fixture(t);
    if (route === "direct") direct(w);
    const text = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
    editSharedFile(w.other, text);
    git(w.other, "push", "origin", "trunk");
    w.plan();
    editSharedFile(w.tree.path, text.replace("one", "ONE"));
    const record = readRecord(w.dir, w.casmId);
    record.worktree!.head = git(w.tree.path, "rev-parse", "HEAD");
    saveRecord(w.dir, record);
    const plan = w.plan();
    w.approve(plan.id);
    if (route === "pr") w.run({ WAIT_CHECKS: "1" });
    editSharedFile(w.other, text.replace("seven", "SEVEN"));
    git(w.other, "push", "origin", "trunk");
    w.run(route === "pr" ? { PR_BEHIND: "1" } : {});
    assert.match(w.view().delivery?.reason ?? "", /重な/);
    assert.equal(w.events().at(-1)?.invalidated, true);
    if (route === "pr") assert.ok(w.remote().startsWith(plan.head));
    assert.equal(git(w.tree.path, "rev-parse", "HEAD"), plan.head);
    const next = w.plan();
    assert.notEqual(next.head, plan.head);
    assert.throws(() => w.approve(plan.id), /納品案/);
  });
