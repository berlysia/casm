import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { git, IDENTITY, until } from "./helpers.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { hubOnce, projectBox, settle, webJson } from "./project-helpers.ts";
import { mechanicalBaseSync, canMechanicalSync } from "../src/project/adopt.ts";
import { append, setVerify, policyOf, readConfig } from "../src/project/store.ts";
import { approvedDelivery } from "../src/project/delivery-state.ts";
import { decisionsOf } from "../src/project/derive.ts";
import { deliveryPlan, prepareDelivery } from "../src/project/delivery.ts";
import { runHub } from "../src/project/hub.ts";
import { recordHold } from "../src/project/hold.ts";
import { newThread, threadView } from "../src/project/thread.ts";
import type { DeliveryPlan } from "../src/project/types.ts";
import { startVerifies, verifyOf } from "../src/project/verify.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { createEnrollToken } from "../src/project/web/credentials.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";
import { readRecord, saveRecord } from "../src/state.ts";

test("only exact forward two-parent merges with disjoint raw changes qualify", (t) => {
  const box = projectBox(IDENTITY);
  t.after(box.cleanup);
  const repo = box.repo;
  const g = (...args: string[]) => git(repo, ...args);
  const commit = (file: string, data: string) => {
    writeFileSync(join(repo, file), data);
    g("add", "-A");
    g("commit", "-m", "edit");
    return g("rev-parse", "HEAD");
  };
  const text = "a\nb\nc\nd\ne\nf\ng\nh\ni\n";
  commit("remove", "remove");
  commit("mode", "mode");
  const root = commit("file", text);
  commit("add", "added");
  commit("file", "A" + text.slice(1));
  g("rm", "remove");
  chmodSync(join(repo, "mode"), 0o755);
  g("update-index", "--chmod=+x", "mode");
  g("update-index", "--add", "--cacheinfo", "160000," + root + ",module");
  g("commit", "-m", "metadata");
  const work = g("rev-parse", "HEAD");
  assert.match(g("ls-tree", work, "module"), /^160000/);
  assert.match(g("ls-tree", work, "mode"), /^100755/);
  g("switch", "--detach", root);
  const first = commit("other", "one"),
    second = commit("other", "two");
  const merge = (a: string, b: string) => g("merge-tree", "--write-tree", a, b);
  const make = (tree: string, ...parents: string[]) =>
    g("commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", "merge");
  const one = make(merge(work, first), work, first);
  const two = make(merge(one, second), one, second);
  const ok = (head: string, tip = second, min = root) =>
    mechanicalBaseSync(repo, work, head, tip, min);
  assert.ok(ok(one));
  assert.ok(ok(two));
  assert.ok(canMechanicalSync(repo, work, first, root));
  assert.ok(!ok(two, first));
  assert.ok(!ok(one, second, second));
  const tree = g("rev-parse", two + "^{tree}");
  const identical = make(g("rev-parse", work + "^{tree}"), root);
  assert.ok(!ok(make(g("rev-parse", work + "^{tree}"), work, identical), identical));
  assert.ok(!ok(make(tree, two, first)));
  assert.ok(!ok(make(tree, second, work)));
  assert.ok(!ok(make(tree, work, first, second)));
  const extra = make(tree, two);
  assert.ok(!ok(extra));
  const altered = make(g("rev-parse", one + "^{tree}"), work, second);
  assert.ok(!ok(altered));
  g("replace", altered, two);
  assert.ok(!ok(altered));
  const same = commit("file", text.replace("i", "I"));
  assert.ok(!canMechanicalSync(repo, work, same, root));
  assert.ok(!ok(make(merge(work, same), work, same), same));
  const reverted = commit("file", text);
  const overlap = make(merge(work, same), work, same);
  assert.ok(!ok(make(merge(overlap, reverted), overlap, reverted), reverted));
  g("mv", "file", "renamed");
  g("commit", "-m", "rename");
  const rename = g("rev-parse", "HEAD");
  assert.ok(!ok(make(merge(work, rename), work, rename), rename));
  const conflict = commit("renamed", "X" + text.slice(1));
  assert.ok(!ok(make(tree, work, conflict), conflict));
  const single = make(tree, work);
  writeFileSync(join(repo, ".git/info/grafts"), [single, work, second].join(" ") + "\n");
  assert.ok(!ok(single));
});

test("mechanical sync accepts more than 1 MiB of raw path records", (t) => {
  const box = projectBox(IDENTITY);
  t.after(box.cleanup);
  const g = (...args: string[]) => git(box.repo, ...args);
  const root = g("rev-parse", "HEAD");
  writeFileSync(join(box.repo, "work"), "work");
  const blob = g("hash-object", "-w", "work");
  const tree = execFileSync("git", ["mktree"], {
    cwd: box.repo,
    encoding: "utf8",
    input: Array.from(
      { length: 11000 },
      (_, i) => "100644 blob " + blob + "\tfile-" + i + "\n",
    ).join(""),
  }).trim();
  const base = g("commit-tree", tree, "-p", root, "-m", "large update");
  g("add", "work");
  g("commit", "-m", "work");
  assert.ok(canMechanicalSync(box.repo, g("rev-parse", "HEAD"), base, root));
});

type Box = Awaited<ReturnType<typeof fixture>>;
function reviewed(w: Box, head: string) {
  append(w.dir, "demo", {
    kind: "thread.reviewed",
    thread: w.thread,
    origin: "agent",
    from: "coord",
    head,
    checks: "ok",
  });
}
// A reviewed head is not integrated while it waits for approval. Exercise the review chain
// through a sync the hub had already started, which it finishes on the next sweep.
function recordSync(dir: string, thread: string, plan: DeliveryPlan, base: string) {
  const casmId = threadView(dir, "demo", thread).casmId!;
  const copy = readRecord(dir, casmId).copy;
  append(dir, "demo", {
    kind: "delivery.progress",
    origin: "hub",
    thread,
    stage: "updating",
    plan,
    planId: plan.id,
    base,
    proposalDescription: copy?.head === plan.head ? copy.description : "",
  });
}
function hubSync(w: Box, base: string) {
  git(w.repo, "fetch", "origin", "trunk");
  const plan = w.plan();
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), plan.head, "preview must not integrate");
  recordSync(w.dir, w.thread, plan, base);
  w.run();
  return w.plan();
}
test("a hold cancels an unstarted update and verifies the newer base only after approval", async (t) => {
  const w = await fixture(t);
  const plan = deliveryPlan(w.dir, "demo", w.thread, w.env);
  recordSync(w.dir, w.thread, plan, w.advance("first"));
  recordHold(w.dir, "demo", w.thread, true, "確認", { assurance: "tty" });
  w.run();
  assert.equal(w.view().delivery?.stage, "review");
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), plan.head);
  const config = setVerify(w.dir, "demo", { command: ["node", "-v"] });
  const verify = () => startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  verify();
  await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 10000);
  const base = w.advance("second");
  w.run();
  verify();
  assert.equal(w.events().filter((e) => e.kind === "verify.started").length, 1);
  assert.equal(w.plan().head, plan.head);
  reviewed(w, plan.head);
  assert.equal(w.view().delivery?.review?.head, plan.head);
  const approval = w.approve(w.plan().id);
  w.run();
  const integration = w
    .events()
    .find((e) => e.kind === "verify.started" && e.approval === approval.seq && e.base === base);
  assert.ok(integration);
  assert.ok(integration.seq > approval.seq);
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), plan.head);
  await until(() => w.events().some((e) => e.started === integration.seq && e.ok === true), 10000);
  w.run();
  assert.equal(w.view().state, "done");
});

function noCopy(w: Box) {
  const record = readRecord(w.dir, w.casmId);
  delete record.copy;
  saveRecord(w.dir, record);
}
for (const success of [true, false])
  test("review and CLI preview follow verification, success=" + success, async (t) => {
    const w = await fixture(t);
    noCopy(w);
    const old = w.plan();
    reviewed(w, old.head);
    const config = setVerify(w.dir, "demo", {
      command: ["node", "-e", "process.exit(" + Number(!success) + ")"],
    });
    const next = hubSync(w, w.advance("aaa"));
    assert.equal(old.message?.subject, next.message?.subject);
    assert.deepEqual(w.view().delivery?.syncedHeads, [old.head]);
    assert.throws(() => w.approve(old.id));
    startVerifies(w.dir, w.env, "demo", config, [w.view()]);
    await until(
      () => verifyOf(w.events(), w.thread)?.state === (success ? "passed" : "failed"),
      10000,
    );
    const coord = threadView(w.dir, "demo", "coord");
    assert.equal(
      coord.undelivered.some((e) => e.kind === "delivery.progress" && e.mechanicalSync),
      false,
    );
    assert.equal(
      coord.undelivered.some((e) => e.kind === "verify.finished"),
      !success,
    );
    const queue = decisionsOf(w.events(), [w.view()], policyOf(readConfig(w.dir, "demo")));
    assert.equal(
      queue.items.some((e) => e.kind === "delivery"),
      success,
    );
    if (success) {
      assert.equal(w.view().delivery?.review?.head, next.head);
      const current = w.plan();
      assert.equal(current.head, next.head);
      w.approve(old.id);
      const approval = approvedDelivery(w.events(), w.thread);
      assert.deepEqual(approval?.plan, current);
      assert.deepEqual(approval?.signedPlan, old);
      w.run();
      assert.ok(
        w.events().some((e) => e.kind === "delivery.publishing" && e.approval === approval?.seq),
      );
    } else {
      assert.equal(w.view().delivery?.review, undefined);
      assert.ok(queue.items.some((e) => e.kind === "stop"));
      assert.throws(() => w.approve(old.id));
      const retry = setVerify(w.dir, "demo", { command: ["node", "-v"] });
      startVerifies(w.dir, w.env, "demo", retry, [w.view()]);
      await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 10000);
      assert.equal(w.view().delivery?.review?.head, next.head);
      assert.ok(
        threadView(w.dir, "demo", "coord").undelivered.some(
          (e) => e.kind === "verify.finished" && e.ok === true,
        ),
      );
    }
  });

test("challenge follows an old preview and retains the signed plan across a second sync", async (t) => {
  const w = await fixture(t);
  const old = w.plan();
  const server = createServer(
    await createWebHandler(
      w.dir,
      { host: "hub.test", owner: "owner", httpsPort: 443, port: 0, notify: { ntfy: null } },
      { env: w.env, outdir: join(w.root, "web") },
    ),
  );
  const auth = new SoftAuthenticator("hub.test", "https://hub.test");
  const token = createEnrollToken(w.dir);
  const enrollment = await webJson(server, "/api/enroll/options", { token });
  await webJson(server, "/api/enroll", { token, credential: auth.register(enrollment.challenge) });
  const path = "/api/p/demo/threads/" + w.thread + "/close";
  w.advance("one");
  const signed = w.plan();
  const challenge = await webJson(server, path + "-challenge", { planId: old.id });
  assert.equal(
    Buffer.from(challenge.challenge, "base64url").subarray(0, 32).toString("hex"),
    signed.id,
  );
  w.advance("two");
  const current = w.plan();
  await webJson(server, path, { credential: auth.assert(challenge.challenge) });
  const receipt = approvedDelivery(w.events(), w.thread);
  assert.deepEqual(receipt?.signedPlan, signed);
  assert.deepEqual(receipt?.plan, current);
});

test("resume a committed preview sync while fetch is unavailable", async (t) => {
  const w = await fixture(t);
  const plan = w.plan();
  const base = w.advance("base-file");
  git(w.repo, "fetch", "origin", "trunk");
  append(w.dir, "demo", {
    kind: "delivery.progress",
    origin: "hub",
    thread: w.thread,
    stage: "updating",
    plan,
    planId: plan.id,
    base,
  });
  git(w.tree.path, "merge", "--no-ff", "-m", "sync", base);
  const head = git(w.tree.path, "rev-parse", "HEAD");
  w.run({ GIT_ALLOW_PROTOCOL: "https" });
  assert.equal(w.view().delivery?.stage, "review", w.view().delivery?.reason ?? "");
  assert.equal(readRecord(w.dir, w.casmId).worktree?.head, head);
  assert.equal(w.plan().head, head);
});

for (const before of [false, true])
  test("a new turn breaks a preview chain, before sync=" + before, async (t) => {
    const w = await fixture(t);
    const old = w.plan();
    reviewed(w, old.head);
    if (!before) hubSync(w, w.advance("extra"));
    append(w.dir, "demo", {
      kind: "turn.finished",
      origin: "hub",
      thread: w.thread,
      turn: 2,
      casmId: w.casmId,
      status: "done",
    });
    if (before) {
      assert.equal(w.view().delivery?.review?.head, old.head);
      hubSync(w, w.advance("extra"));
    }
    assert.equal(w.view().delivery?.review, undefined);
    if (!before) assert.throws(() => w.approve(old.id));
  });

for (const external of [false, true])
  test("BEHIND rechecks the new PR head in isolation, external=" + external, async (t) => {
    const w = await fixture(t);
    append(w.dir, "demo", {
      kind: "delivery.hold",
      thread: w.thread,
      origin: "human",
      hold: true,
      reason: "review",
    });
    if (external)
      append(w.dir, "demo", {
        kind: "post",
        thread: w.thread,
        origin: "agent",
        taintSource: "direct",
        tainted: true,
        text: "external",
      });
    const config = setVerify(w.dir, "demo", {
      command: [
        "node",
        "-e",
        "const fs=require('node:fs');if(fs.existsSync('later') && process.cwd()===process.argv[1])process.exit(1)",
        w.tree.path,
      ],
    });
    startVerifies(w.dir, w.env, "demo", config, [w.view()]);
    await until(
      () => verifyOf(w.events(), w.thread)?.state === (external ? "skipped" : "passed"),
      10000,
    );
    const p = w.plan();
    w.approve(p.id);
    if (external) {
      w.run();
      await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 10000);
    }
    w.run({ WAIT_CHECKS: "1" });
    w.advance("later");
    w.run({ PR_BEHIND: "1" });
    const synced = git(w.tree.path, "rev-parse", "HEAD");
    assert.notEqual(synced, p.head, JSON.stringify(w.view().delivery));
    assert.ok(approvedDelivery(w.events(), w.thread));
    w.run();
    await until(
      () =>
        verifyOf(w.events(), w.thread)?.commit === synced &&
        verifyOf(w.events(), w.thread)?.state === "passed",
      10000,
    );
    assert.ok(
      w.events().some((e) => e.kind === "verify.started" && e.commit === synced && e.approval),
    );
    w.run({ PR_REFRESH: "1" });
    assert.equal(w.view().state, "done", JSON.stringify(w.view().delivery));
    assert.ok(
      readFileSync(join(w.bare, "calls"), "utf8").includes(
        '"--match-head-commit","' + synced + '"',
      ),
    );
    assert.equal(w.remote(), "");
    assert.ok(!existsSync(w.tree.path));
  });

for (const change of ["hold", "verify", "message"])
  test("approval stops after new " + change, async (t) => {
    const w = await fixture(t);
    w.approve(w.plan().id);
    if (change === "verify") setVerify(w.dir, "demo", { command: ["node", "-v"] });
    else if (change === "hold") {
      recordHold(w.dir, "demo", w.thread, true, "later", { assurance: "tty" });
      assert.ok(approvedDelivery(w.events(), w.thread));
    } else
      append(w.dir, "demo", { kind: "message", thread: w.thread, origin: "human", text: "later" });
    w.run();
    assert.equal(approvedDelivery(w.events(), w.thread), undefined);
    assert.equal(w.remote(), "");
  });

test("external sync skips checks until approval and preserves the recommendation", async (t) => {
  const w = await fixture(t);
  append(w.dir, "demo", {
    kind: "post",
    origin: "agent",
    thread: w.thread,
    taintSource: "direct",
    tainted: true,
    text: "outside",
  });
  append(w.dir, "demo", {
    kind: "ask",
    origin: "agent",
    thread: w.thread,
    casmId: w.casmId,
    turn: 1,
    irreversible: false,
    recommended: 0,
    question: "continue?",
    options: [
      { label: "yes", consequence: "continue" },
      { label: "no", consequence: "stop" },
    ],
  });
  const config = setVerify(w.dir, "demo", { command: ["node", "-e", "process.exit(0)"] });
  const old = w.plan();
  reviewed(w, old.head);
  const next = hubSync(w, w.advance("extra"));
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  assert.equal(w.view().delivery?.review?.head, next.head);
  assert.equal(w.view().cards.length, 1);
  assert.equal(verifyOf(w.events(), w.thread)?.state, "skipped");
  assert.ok(
    !threadView(w.dir, "demo", "coord").undelivered.some((e) => e.kind === "verify.skipped"),
  );
  assert.ok(!w.events().some((e) => e.kind === "verify.started"));
  w.approve(old.id);
  w.run();
  await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 10000);
  w.run();
  assert.equal(w.view().state, "done");
});

test("BEHIND verification failure releases approval before the next push", async (t) => {
  const w = await fixture(t);
  const config = setVerify(w.dir, "demo", {
    command: ["node", "-e", "if(require('node:fs').existsSync('later'))process.exit(1)"],
  });
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 10000);
  const p = w.plan();
  w.approve(p.id);
  w.run({ WAIT_CHECKS: "1" });
  w.advance("later");
  w.run({ PR_BEHIND: "1" });
  w.run();
  await until(() => verifyOf(w.events(), w.thread)?.state === "failed", 10000);
  w.run();
  assert.equal(w.events().at(-1)?.invalidated, true);
  assert.ok(w.remote().startsWith(p.head));
  assert.equal(approvedDelivery(w.events(), w.thread), undefined);
});

test("agy fallback still allows the hub to integrate a clean base", async (t) => {
  const w = await fixture(t);
  const record = readRecord(w.dir, w.casmId);
  saveRecord(w.dir, { ...record, agent: "agy", write: false, agyReadOnlyFallback: true });
  const old = w.plan();
  const base = w.advance("independent.txt");
  const next = hubSync(w, base);
  assert.equal(git(w.tree.path, "show", "-s", "--format=%P", next.head), old.head + " " + base);
  assert.equal(readRecord(w.dir, w.casmId).write, false);
});

test("agy fallback reports a BEHIND conflict without changing the worktree", async (t) => {
  const w = await fixture(t);
  const record = readRecord(w.dir, w.casmId);
  saveRecord(w.dir, { ...record, agent: "agy", write: false, agyReadOnlyFallback: true });
  const p = w.plan();
  w.approve(p.id);
  w.run({ WAIT_CHECKS: "1" });
  w.advance("out.txt");
  w.run({ PR_BEHIND: "1" });
  assert.equal(w.view().delivery?.stage, "stopped");
  const reason = String(w.view().delivery?.reason);
  assert.match(reason, /読み取り専用のため、.*衝突を自動で展開しませんでした/);
  assert.match(reason, /書き込める担当に衝突の解消を依頼/);
  assert.equal(git(w.tree.path, "status", "--porcelain"), "");
  const merge = git(w.tree.path, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD");
  assert.equal(existsSync(merge), false);
  assert.ok(!w.events().some((e) => e.deliveryConflict));
});

test("BEHIND conflict expands in the worktree and stops delivery", async (t) => {
  const w = await fixture(t);
  const p = w.plan();
  w.approve(p.id);
  w.run({ WAIT_CHECKS: "1" });
  w.advance("out.txt");
  w.run({ PR_BEHIND: "1" });
  assert.equal(w.view().delivery?.stage, "conflict");
  assert.match(git(w.tree.path, "ls-files", "-u"), /out.txt/);
  assert.equal(approvedDelivery(w.events(), w.thread), undefined);
});

test("resume a committed sync after approval without another signature", async (t) => {
  const w = await fixture(t);
  const initial = w.plan();
  w.approve(initial.id);
  const base = w.advance("base-file");
  git(w.repo, "fetch", "origin", "trunk");
  append(w.dir, "demo", {
    kind: "delivery.progress",
    origin: "hub",
    thread: w.thread,
    stage: "updating",
    plan: initial,
    planId: initial.id,
    base,
  });
  git(w.tree.path, "merge", "--no-ff", "-m", "sync", base);
  const head = git(w.tree.path, "rev-parse", "HEAD");
  w.run();
  assert.equal(w.view().delivery?.stage, "checks");
  assert.equal(w.view().delivery?.head, head);
  w.run();
  assert.equal(w.view().state, "done");
  assert.equal(git(w.repo, "rev-parse", "origin/trunk^2"), head);
  assert.equal(w.events().filter((e) => e.kind === "delivery.approved").length, 1);
});

for (const sameTree of [false, true])
  test(
    "a synced review stays open through the unchanged-thread sweep, same tree=" + sameTree,
    async (t) => {
      const box = projectBox(IDENTITY);
      t.after(box.cleanup);
      const { dir, repo, env } = box;
      const request = append(dir, "demo", {
        kind: "thread.requested",
        origin: "agent",
        thread: "coord",
        agent: "codex",
        brief: "review",
        workKind: "review",
      });
      box.setResult('@casm {"kind":"state","state":"review_ready"}');
      const { thread, casmId } = await newThread(
        dir,
        { ...env, FAKE_WRITE: "result.txt" },
        {
          project: "demo",
          origin: "human",
          agent: "codex",
          brief: "review",
          mode: "worktree",
          requestSeq: request.seq,
        },
      );
      await settle(dir);
      const before = readRecord(dir, casmId).worktree!;
      append(dir, "demo", {
        kind: "thread.reviewed",
        thread,
        origin: "agent",
        from: "coord",
        head: before.head,
        checks: "ok",
      });
      const file = sameTree ? "result.txt" : "other.txt";
      writeFileSync(join(repo, file), sameTree ? readFileSync(join(before.path, file)) : "other");
      git(repo, "add", file);
      git(repo, "commit", "-m", "advance main");
      const preview = prepareDelivery(dir, "demo", thread, env);
      assert.equal(preview.head, before.head, "preview must not integrate");
      recordSync(dir, thread, preview, git(repo, "rev-parse", "main"));
      await runHub(dir, env, hubOnce);
      await settle(dir);
      const plan = deliveryPlan(dir, "demo", thread, env);
      assert.notEqual(plan.head, before.head);
      assert.equal(
        git(repo, "rev-parse", plan.head + "^{tree}") === git(repo, "rev-parse", "main^{tree}"),
        sameTree,
      );
      await runHub(dir, env, hubOnce);
      await settle(dir);
      const view = threadView(dir, "demo", thread);
      assert.equal(view.state, "review_ready");
      assert.equal(view.delivery?.head, plan.head);
      assert.equal(view.delivery?.review?.originalHead, sameTree ? undefined : before.head);
    },
  );
