import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changeMessage } from "../src/project/change-message.ts";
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

test("contextual subjects preserve conventional titles, sanitize lines and infer scope", () => {
  const thread = "t-123";
  const title = (text: string, path = "src/project/git.ts") =>
    changeMessage(text, [path], thread).subject;
  assert.equal(title("push の不具合を修正"), "fix(project): push の不具合を修正");
  assert.equal(title("手順を追加", "docs/ci.md"), "docs: 手順を追加");
  assert.equal(title("refactor(cli): simplify parsing"), "refactor(cli): simplify parsing");
  assert.doesNotMatch(title("追加\n@everyone\0"), /[\n@\0]/);
  assert.equal(Array.from(title("長".repeat(100))).length, 72);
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
      assert.equal(
        git(w.repo, "--git-dir=" + w.bare, "show", "-s", "--format=%P", "trunk"),
        w.initial + " " + p.head,
      );
      for (const ref of ["trunk", "trunk^2"]) {
        const log = git(w.repo, "--git-dir=" + w.bare, "show", "-s", "--format=%B", ref);
        assert.match(log, /^feat\(out\): 出力ファイルを追加/);
        assert.ok(log.includes("Casm-Thread: " + w.thread));
      }
      assert.equal(existsSync(join(w.bare, "calls")), false);
      assert.equal(w.remote(), "");
      assert.equal(existsSync(w.tree.path), false);
      assert.equal(git(w.repo, "branch", "--list", p.branch), "");
      assert.equal(readFileSync(join(w.repo, ".gitkeep"), "utf8"), "dirty\n");
    },
  );

test("direct conflict after approval preserves both tips, checkout and worktree", async (t) => {
  const w = await fixture(t);
  direct(w);
  const p = w.plan();
  w.approve(p.id);
  const tip = w.advance("out.txt");
  w.run();
  assert.match(w.view().delivery?.reason ?? "", /衝突/);
  assert.equal(git(w.repo, "--git-dir=" + w.bare, "rev-parse", "trunk"), tip);
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), p.head);
  assert.equal(git(w.tree.path, "status", "--porcelain"), "");
  assert.equal(w.remote(), "");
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
  assert.equal(subject, "feat(out): 出力ファイルを追加");
  assert.match(create[create.indexOf("--body") + 1]!, /変更内容.*out.txt.*検証.*検査記録なし/s);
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
