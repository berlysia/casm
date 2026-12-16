import assert from "node:assert/strict";
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sweep } from "../src/project/hub.ts";
import { close, recordTarget } from "../src/project/human.ts";
import { setVerify, append } from "../src/project/store.ts";
import { allThreads, newThread, threadView } from "../src/project/thread.ts";
import { approvedDelivery } from "../src/project/delivery-state.ts";
import { deliveryPlan, resumeDeliveries } from "../src/project/delivery.ts";
import { digest } from "../src/project/coordinator.ts";
import { inboxText } from "../src/project/render.ts";
import { readRecord, saveRecord } from "../src/state.ts";
import { snapshot } from "../src/worktree.ts";
import { startVerifies, verifyOf } from "../src/project/verify.ts";
import { git, until } from "./helpers.ts";
import { createServer } from "node:http";
import { createWebHandler } from "../src/project/web/server.ts";
import { createEnrollToken } from "../src/project/web/credentials.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";
import { human, settle, webJson } from "./project-helpers.ts";
import { fixture } from "./project-delivery-fixture.ts";

test("delivery starts at the fetched origin HEAD and one tty approval covers PR, merge and cleanup", async (t) => {
  const w = await fixture(t);
  assert.notEqual(w.initial, w.local);
  assert.equal(w.tree.base, w.initial);
  assert.equal(w.view().targetRef, "refs/heads/trunk");
  assert.equal(readFileSync(join(w.tree.path, "upstream"), "utf8"), "upstream\n");
  assert.throws(
    () => close(w.dir, "demo", w.thread, "adopted", w.env, human),
    /--plan [0-9a-f]{64}/,
  );
  w.run();
  assert.equal(w.remote(), "");
  assert.equal(existsSync(join(w.bare, "calls")), false);
  const p = w.plan();
  assert.match(digest(w.dir, "demo", "test").text, /作業 clone の old/);
  w.approve(p.id);
  await sweep(w.dir, w.env, "demo", { once: true, maxConcurrent: 0 });
  const closed = w.events().findLast((e) => e.kind === "thread.closed" && e.thread === w.thread)!;
  assert.deepEqual(
    [closed.kind, closed.verdict, closed.pushed, closed.cleaned],
    ["thread.closed", "adopted", true, true],
    JSON.stringify(closed),
  );
  assert.equal(
    git(w.other, "ls-remote", "origin", "refs/heads/trunk").split("\t")[0],
    git(w.repo, "rev-parse", "origin/trunk"),
  );
  assert.equal(git(w.repo, "rev-parse", "origin/trunk^2"), p.head);
  assert.equal(w.view().delivery, undefined);
  assert.equal(w.remote(), "");
  assert.equal(git(w.repo, "branch", "--list", p.branch), "");
  assert.equal(existsSync(w.tree.path), false);
  assert.equal(git(w.repo, "branch", "--show-current"), "old");
  assert.equal(readFileSync(join(w.repo, ".gitkeep"), "utf8"), "dirty\n");
});

test("a changed snapshot or target cannot use the reviewed plan", async (t) => {
  const w = await fixture(t);
  const p = w.plan();
  assert.throws(() => close(w.dir, "demo", w.thread, "patched", w.env, human, { merge: true }), {
    exitCode: 2,
  });
  recordTarget(w.dir, "demo", w.thread, "main", { assurance: "tty" });
  assert.throws(() => w.approve(p.id), { exitCode: 4 });
  git(w.tree.path, "commit", "--allow-empty", "-m", "replacement");
  assert.throws(() => w.approve(p.id), { exitCode: 4 });
  w.run();
  assert.equal(w.remote(), "");
});

test("clean upstream advances get a new snapshot and verification before approval", async (t) => {
  const w = await fixture(t);
  const p = w.plan();
  w.advance("new-file");
  setVerify(w.dir, "demo", { command: ["node", "-e", "process.exit(0)"] });
  const next = w.plan();
  assert.notEqual(next.id, p.id);
  assert.equal(git(w.tree.path, "rev-parse", "HEAD^1"), p.head);
  assert.throws(() => w.approve(p.id), { exitCode: 4 });
  assert.throws(() => w.approve(next.id), /verify/);
  startVerifies(
    w.dir,
    w.env,
    "demo",
    setVerify(w.dir, "demo", { command: ["node", "-e", "process.exit(0)"] }),
    [w.view()],
  );
  await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 5000);
  assert.equal(verifyOf(w.events(), w.thread)?.commit, next.head);
  assert.throws(() => w.approve(next.id), /納品案/);
  w.approve(w.plan().id);
  w.run();
  assert.equal(w.view().state, "done");
});

test("a restarted hub reuses the PR and guards cleanup against replacement of either ref", async (t) => {
  const w = await fixture(t);
  const plan = w.plan();
  w.approve(plan.id);
  w.run({ WAIT_CHECKS: "1" });
  assert.equal(w.view().delivery?.stage, "checks");
  assert.match(inboxText("demo", [w.view()], w.events()), /未納品（チェック待ち）/);
  w.run({ WAIT_CHECKS: "1" });
  w.run({ REPLACE_BRANCH: "1" });
  assert.equal(w.view().delivery?.stage, "cleanup");
  assert.equal(existsSync(w.tree.path), true);
  assert.notEqual(w.remote().split("\t")[0], plan.head);
  git(w.repo, "push", "--force", "origin", plan.head + ":refs/heads/" + plan.branch);
  git(w.tree.path, "commit", "--allow-empty", "-m", "local replacement");
  w.run();
  assert.match(w.view().delivery!.reason!, /ローカルブランチ/);
  git(w.tree.path, "reset", "--hard", plan.head);
  w.run();
  w.run();
  assert.equal(w.view().state, "done");
  const calls = readFileSync(join(w.bare, "calls"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)[1]);
  assert.equal(calls.filter((c) => c === "create").length, 1);
  assert.equal(calls.filter((c) => c === "merge").length, 1);
  assert.equal(w.events().filter((e) => e.kind === "thread.closed").length, 1);
});

test("a declined merge and legacy adopted thread stay in the coordinator's outstanding work", async (t) => {
  const w = await fixture(t);
  w.approve(deliveryPlan(w.dir, "demo", w.thread, w.env).id);
  w.run({ REFUSE_MERGE: "1" });
  assert.match(w.view().delivery!.reason!, /only squash allowed/);
  append(w.dir, "demo", {
    kind: "thread.closed",
    thread: w.thread,
    origin: "human",
    verdict: "adopted",
  });
  assert.equal(w.view().delivery?.stage, "legacy");
  assert.match(digest(w.dir, "demo", "restart").text.split("## スレッド")[0]!, /未納品（要確認）/);
  assert.match(inboxText("demo", allThreads(w.dir, "demo"), w.events()), /未納品（要確認）/);
});

test("only an explicit intermediate target is integrated locally and the default still awaits delivery", async (t) => {
  const w = await fixture(t);
  git(w.repo, "branch", "integration", w.initial);
  recordTarget(w.dir, "demo", w.thread, "integration", { assurance: "tty" });
  const p = w.plan();
  assert.equal(p.intermediate, true);
  w.approve(p.id);
  w.run();
  assert.equal(git(w.repo, "rev-parse", "integration^2"), p.head);
  assert.equal(w.remote(), "");
  assert.equal(w.view().delivery?.stage, "integrated");
  assert.equal(w.plan().target, "trunk");
  assert.equal(git(w.repo, "branch", "--show-current"), "old");
});

test("an already created PR survives interruption before its ledger receipt", async (t) => {
  const w = await fixture(t);
  const p = w.plan();
  w.approve(p.id);
  git(w.repo, "push", "origin", p.head + ":refs/heads/" + p.branch);
  writeFileSync(
    join(w.bare, "pull-7.json"),
    JSON.stringify({
      state: "OPEN",
      number: 7,
      title: p.message!.subject,
      body: p.message!.description,
      headRefName: p.branch,
      headRefOid: p.head,
      baseRefName: p.target,
      isCrossRepository: false,
    }),
  );
  w.run();
  assert.equal(w.view().state, "done");
  assert.doesNotMatch(readFileSync(join(w.bare, "calls"), "utf8"), /"create"/);
});

for (const advanced of [false, true])
  test(
    "cloud cleanup binds the received claude/* tip, upstream advanced=" + advanced,
    async (t) => {
      const w = await fixture(t);
      const record = readRecord(w.dir, w.casmId);
      const branch = "claude/cloud-worker";
      git(w.repo, "push", "origin", w.tree.head + ":refs/heads/" + branch);
      git(w.repo, "worktree", "remove", w.tree.path);
      git(w.repo, "branch", "-D", w.tree.branch);
      record.worktree = null;
      record.mode = "cloud";
      record.cwd = w.repo;
      record.cloud = {
        remote: w.bare,
        branch,
        head: w.tree.head,
        sessionUrl: null,
        startedFrom: null,
        turn: 1,
        received: 1,
        seenHeads: {},
        collect: false,
      };
      saveRecord(w.dir, record);
      if (advanced) w.advance("advanced");
      const p = w.plan();
      assert.equal(p.cloudSource?.branch ?? p.remoteBranch, branch);
      w.approve(p.id);
      w.run();
      assert.equal(w.view().state, "done", JSON.stringify(w.events().at(-1)));
      assert.equal(git(w.repo, "ls-remote", "origin", "refs/heads/" + branch), "");
      assert.equal(git(w.repo, "branch", "--list", w.tree.branch), "");
    },
  );

test("a repository that rejects PR creation stays undelivered and the hub stops retrying", async (t) => {
  const w = await fixture(t);
  w.approve(w.plan().id);
  w.run({ REFUSE_CREATE: "1" });
  assert.equal(w.view().delivery?.stage, "stopped");
  assert.match(w.view().delivery!.reason!, /PR creation disabled/);
  w.run();
  assert.equal(w.view().delivery?.stage, "stopped");
  assert.equal(existsSync(w.tree.path), true);
});

test("an externally completed delivery only auto closes after remote ancestry and cleanup", async (t) => {
  const w = await fixture(t);
  const ref = "refs/heads/" + w.tree.branch;
  git(w.repo, "push", "origin", w.tree.head + ":" + ref);
  git(w.repo, "push", "origin", w.tree.head + ":refs/heads/trunk");
  git(w.repo, "worktree", "remove", w.tree.path);
  git(w.repo, "branch", "-D", w.tree.branch);
  await sweep(w.dir, w.env, "demo", { once: true, maxConcurrent: 0 });
  assert.notEqual(w.view().state, "done");
  git(w.repo, "push", "--force-with-lease=" + ref + ":" + w.tree.head, "origin", ":" + ref);
  await sweep(w.dir, w.env, "demo", { once: true, maxConcurrent: 0 });
  assert.equal(w.view().state, "done");
  assert.equal(w.events().findLast((e) => e.kind === "thread.closed")?.cleaned, true);
});

for (const conflict of [false, true]) {
  test("manual approvals are delivered in receipt order, conflict=" + conflict, async (t) => {
    const w = await fixture(t);
    w.setResult('@casm {"kind":"state","state":"review_ready","reason":"another worker"}');
    const first = await newThread(
      w.dir,
      { ...w.env, FAKE_WRITE: conflict ? "out.txt" : "first.txt" },
      {
        project: "demo",
        origin: "human",
        agent: "codex",
        brief: "first delivery",
        mode: "worktree",
      },
    );
    await settle(w.dir);
    // Approve in the opposite order to creation and sweep both while the first awaits checks.
    const plan = deliveryPlan(w.dir, "demo", first.thread, w.env);
    close(w.dir, "demo", first.thread, "adopted", w.env, human, { planId: plan.id });
    const second = w.plan();
    w.approve(second.id);
    const run = (over = {}) =>
      resumeDeliveries(w.dir, "demo", allThreads(w.dir, "demo"), { ...w.env, ...over });
    w.run(); // A sweep limited to the second worker must still see the earlier receipt.
    assert.equal(w.remote(), "");
    run({ WAIT_CHECKS: "1" });
    run({ WAIT_CHECKS: "1" });
    assert.equal(threadView(w.dir, "demo", first.thread).delivery?.stage, "checks");
    assert.equal(w.remote(), "");
    run();
    assert.equal(threadView(w.dir, "demo", first.thread).state, "done");
    run();
    run();
    assert.equal(w.events().filter((e) => e.kind === "delivery.approved").length, 2);
    if (conflict) {
      assert.equal(w.view().delivery?.stage, "conflict");
      const prompts = w.events().filter((e) => e.deliveryConflict === true);
      assert.deepEqual(prompts.map((e) => e.thread), [w.thread]);
      assert.equal(approvedDelivery(w.events(), w.thread), undefined);
      assert.equal(w.remote(), "");
      assert.equal(git(w.tree.path, "rev-parse", "HEAD"), second.head);
      assert.match(git(w.tree.path, "ls-files", "-u"), /out.txt/);
      assert.equal(git(w.repo, "rev-parse", "origin/trunk^2"), plan.head);
      assert.throws(() => w.approve(second.id), { exitCode: 4 });
      writeFileSync(join(w.tree.path, "out.txt"), "resolved\n");
      const record = readRecord(w.dir, w.casmId);
      snapshot(record, w.env);
      saveRecord(w.dir, record);
      assert.throws(() => w.approve(second.id), { exitCode: 4 });
      w.approve(w.plan().id);
      run();
      assert.equal(w.view().state, "done");
    } else {
      assert.equal(w.view().state, "done");
      assert.equal(git(w.repo, "rev-parse", "origin/trunk^2"), second.head);
      assert.equal(git(w.repo, "rev-parse", "origin/trunk^1^2"), plan.head);
      for (const [head, path] of [
        [plan.head, "first.txt"],
        [second.head, "out.txt"],
      ] as const)
        assert.equal(
          git(w.repo, "show", "origin/trunk:" + path),
          git(w.repo, "show", head + ":" + path),
        );
    }
  });
}

test("a pending PR leaves other delivery targets free", async (t) => {
  const w = await fixture(t);
  const second = await newThread(
    w.dir,
    { ...w.env, FAKE_WRITE: "independent.txt" },
    {
      project: "demo",
      origin: "human",
      agent: "codex",
      brief: "intermediate delivery",
      mode: "worktree",
    },
  );
  await settle(w.dir);
  git(w.repo, "branch", "integration", w.initial);
  recordTarget(w.dir, "demo", second.thread, "integration", { assurance: "tty" });
  const plan = deliveryPlan(w.dir, "demo", second.thread, w.env);
  w.approve(w.plan().id);
  close(w.dir, "demo", second.thread, "adopted", w.env, human, { planId: plan.id });
  resumeDeliveries(w.dir, "demo", allThreads(w.dir, "demo"), { ...w.env, WAIT_CHECKS: "1" });
  assert.equal(w.view().delivery?.stage, "checks");
  assert.equal(threadView(w.dir, "demo", second.thread).delivery?.stage, "integrated");
  assert.equal(git(w.repo, "rev-parse", "integration^2"), plan.head);
});

test("a new work commit after approval requires a new approval", async (t) => {
  const w = await fixture(t);
  const original = w.plan();
  w.approve(original.id);
  writeFileSync(join(w.tree.path, "out.txt"), "subsequent work");
  const record = readRecord(w.dir, w.casmId);
  snapshot(record, w.env);
  saveRecord(w.dir, record);
  w.run();
  assert.equal(w.view().delivery?.stage, "review");
  assert.equal(approvedDelivery(w.events(), w.thread), undefined);
  assert.equal(w.remote(), "");
  assert.equal(git(w.tree.path, "status", "--porcelain"), "");
  assert.throws(() => w.approve(original.id), { exitCode: 4 });
  w.approve(w.plan().id);
  w.run();
  assert.equal(w.view().state, "done");
});

for (const success of [true, false]) {
  test(
    "verify checks the signed work together with the new base, success=" + success,
    async (t) => {
      const w = await fixture(t);
      const plan = w.plan();
      const config = setVerify(w.dir, "demo", {
        command: [
          "node",
          "-e",
          "const fs = require('node:fs'); if (!fs.existsSync('out.txt')) process.exit(2); " +
            "if (process.cwd() !== process.argv[1] && (!fs.existsSync('later') || process.argv[2] === 'false')) process.exit(1)",
          w.tree.path,
          String(success),
        ],
      });
      startVerifies(w.dir, w.env, "demo", config, [w.view()]);
      await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 5000);
      w.approve(w.plan().id);
      w.advance("later");
      w.run();
      assert.equal(w.remote(), "");
      assert.equal(git(w.tree.path, "rev-parse", "HEAD"), plan.head);
      await until(
        () => verifyOf(w.events(), w.thread)?.state === (success ? "passed" : "failed"),
        5000,
      );
      const checked = verifyOf(w.events(), w.thread)!.commit!;
      assert.equal(git(w.repo, "rev-parse", checked + "^2"), plan.head);
      assert.equal(
        git(w.repo, "rev-parse", checked + "^1"),
        git(w.repo, "rev-parse", "origin/trunk"),
      );
      w.run();
      if (success) assert.equal(w.view().state, "done");
      else {
        assert.equal(w.view().delivery?.stage, "review");
        assert.equal(git(w.tree.path, "status", "--porcelain"), "");
        assert.equal(w.remote(), "");
      }
      assert.equal(approvedDelivery(w.events(), w.thread), undefined);
    },
  );
}

test("a failed required PR check releases the manual approval", async (t) => {
  const w = await fixture(t);
  w.approve(w.plan().id);
  w.run({ FAIL_CHECKS: "1" });
  assert.equal(w.view().delivery?.stage, "review");
  assert.match(w.view().delivery!.reason!, /build/);
  assert.equal(approvedDelivery(w.events(), w.thread), undefined);
  assert.equal(git(w.tree.path, "status", "--porcelain"), "");
  assert.equal(git(w.repo, "rev-parse", "origin/trunk"), w.initial);
});

test("legacy adopted work is reconciled with origin and remaining refs", async (t) => {
  const w = await fixture(t);
  append(w.dir, "demo", {
    kind: "thread.closed",
    thread: w.thread,
    origin: "human",
    verdict: "adopted",
  });
  w.run();
  assert.match(w.view().delivery!.reason!, /trunk に採用した head がありません/);
  assert.equal(w.view().delivery!.owner, "調整役");
});

test("legacy adopted work already on the default branch has its leftover refs removed", async (t) => {
  const w = await fixture(t);
  const head = git(w.tree.path, "rev-parse", "HEAD");
  git(w.repo, "push", "origin", head + ":refs/heads/trunk");
  git(w.repo, "push", "origin", head + ":refs/heads/" + w.tree.branch);
  append(w.dir, "demo", {
    kind: "thread.closed",
    thread: w.thread,
    origin: "human",
    verdict: "adopted",
  });
  assert.equal(w.view().delivery?.stage, "legacy");
  w.run();
  assert.equal(w.view().delivery, undefined);
  assert.equal(existsSync(w.tree.path), false);
  assert.equal(git(w.repo, "branch", "--list", w.tree.branch), "");
  assert.equal(w.remote(), "");
  assert.equal(readRecord(w.dir, w.casmId).worktree!.removed, true);
});

test("legacy adopted work keeps a worktree with changes or commits beyond the default branch", async (t) => {
  const w = await fixture(t);
  const head = git(w.tree.path, "rev-parse", "HEAD");
  git(w.repo, "push", "origin", head + ":refs/heads/trunk");
  writeFileSync(join(w.tree.path, "note.txt"), "unsaved\n");
  append(w.dir, "demo", {
    kind: "thread.closed",
    thread: w.thread,
    origin: "human",
    verdict: "adopted",
  });
  w.run();
  assert.match(w.view().delivery!.reason!, /worktree に未コミットの変更があります/);
  assert.equal(existsSync(join(w.tree.path, "note.txt")), true);
  assert.notEqual(git(w.repo, "branch", "--list", w.tree.branch), "");
});

test("preparation distinguishes SSH unlock hints from session locks and reports other errors verbatim", async (t) => {
  const w = await fixture(t);
  const gate = {
    blocked: () => false,
    wait(key: string, error: unknown) {
      assert.equal(key, w.thread);
      assert.match(String(error), /keys ssh unlock/);
      called++;
    },
  };
  let called = 0;
  const bin = join(w.root, "git-wrapper");
  mkdirSync(bin);
  const path = join(bin, "git");
  const env = { ...w.env, PATH: bin + ":" + w.bin };
  writeFileSync(
    path,
    '#!/bin/sh\nif [ "$3" = ls-remote ]; then echo "keys ssh unlock" >&2; exit 1; fi\nexec /usr/bin/git "$@"',
    { mode: 0o700 },
  );
  resumeDeliveries(w.dir, "demo", [w.view()], env, gate);
  assert.equal(called, 1);
  assert.equal(w.view().delivery?.stage, "review");
  writeFileSync(
    path,
    '#!/bin/sh\nif [ "$3" = ls-remote ]; then echo "unlock quota exceeded" >&2; exit 1; fi\nexec /usr/bin/git "$@"',
  );
  resumeDeliveries(w.dir, "demo", [w.view()], env, gate);
  assert.equal(w.view().delivery?.reason, "unlock quota exceeded");
});

test("a signed plan survives SSH lock before approval recording, lost push response and cleanup", async (t) => {
  const w = await fixture(t);
  const plan = w.plan();
  const bin = join(w.root, "git-wrapper");
  mkdirSync(bin);
  const step = join(w.root, "step");
  const pushes = join(w.root, "pushes");
  const env = { ...w.env, STEP: step, PUSHES: pushes, PATH: bin + ":" + w.bin };
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
step=$(/bin/cat "$STEP")
if [ "$3" = ls-remote ] && [ "$step" = locked ]; then echo 'keys ssh unlock' >&2; exit 1; fi
if [ "$3" = push ]; then
  echo "$*" >> "$PUSHES"
  if [ "$step" = cleanup ]; then echo 'Permission denied (publickey)' >&2; exit 1; fi
  /usr/bin/git "$@" || exit 1
  if [ "$step" = lost ]; then echo 'remote end hung up unexpectedly' >&2; exit 1; fi
  exit 0
fi
exec /usr/bin/git "$@"`,
    { mode: 0o700 },
  );
  writeFileSync(step, "ready");
  const server = createServer(
    await createWebHandler(
      w.dir,
      {
        host: "hub.test",
        owner: "owner",
        httpsPort: 443,
        port: 0,
        notify: { ntfy: null },
      },
      { env, outdir: join(w.root, "web") },
    ),
  );
  const auth = new SoftAuthenticator("hub.test", "https://hub.test");
  const token = createEnrollToken(w.dir);
  const enrollment = await webJson(server, "/api/enroll/options", { token });
  await webJson(server, "/api/enroll", { token, credential: auth.register(enrollment.challenge) });
  const path = "/api/p/demo/threads/" + w.thread + "/close";
  const challenge = await webJson(server, path + "-challenge", { planId: plan.id });
  writeFileSync(step, "locked");
  const approval = await webJson(server, path, { credential: auth.assert(challenge.challenge) });
  assert.equal(approvedDelivery(w.events(), w.thread)?.assurance, "passkey");
  const run = () => resumeDeliveries(w.dir, "demo", [w.view()], env);
  run();
  assert.equal(approvedDelivery(w.events(), w.thread)?.seq, approval.seq);
  writeFileSync(step, "lost");
  run();
  assert.ok(w.remote().startsWith(plan.head));
  writeFileSync(step, "cleanup");
  run();
  assert.equal(approvedDelivery(w.events(), w.thread)?.seq, approval.seq);
  assert.ok(!existsSync(w.tree.path));
  writeFileSync(step, "ready");
  run();
  run();
  assert.equal(w.view().state, "done");
  assert.equal(w.events().filter((e) => e.kind === "thread.closed").length, 1);
  assert.equal(
    readFileSync(pushes, "utf8")
      .split("\n")
      .filter((s) => s.includes("origin " + plan.head + ":")).length,
    1,
  );
});
