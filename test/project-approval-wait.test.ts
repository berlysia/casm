import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, until } from "./helpers.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { append, policyOf, readConfig, setVerify } from "../src/project/store.ts";
import { approvedDelivery } from "../src/project/delivery-state.ts";
import { prepareDelivery } from "../src/project/delivery.ts";
import { decisionsOf } from "../src/project/derive.ts";
import { startVerifies, verifyOf } from "../src/project/verify.ts";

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

// The default branch changes the same file as the work. Identical content merges
// cleanly, different content conflicts.
function advanceSameFile(w: Box, same: boolean) {
  const work = readFileSync(join(w.tree.path, "out.txt"), "utf8");
  writeFileSync(join(w.other, "out.txt"), same ? work : "upstream\n");
  git(w.other, "add", "out.txt");
  git(w.other, "commit", "-m", "advance default on the same file");
  git(w.other, "push", "origin", "trunk");
  git(w.repo, "fetch", "origin", "trunk");
  return git(w.other, "rev-parse", "HEAD");
}

function approvalItem(w: Box) {
  return decisionsOf(w.events(), [w.view()], policyOf(readConfig(w.dir, "demo"))).items.find(
    (e) => e.kind === "delivery" && e.thread === w.thread,
  );
}

async function reviewedWithVerify(w: Box) {
  const config = setVerify(w.dir, "demo", { command: ["node", "-e", "process.exit(0)"] });
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 10000);
  const plan = w.plan();
  reviewed(w, plan.head);
  assert.ok(approvalItem(w));
  return plan;
}

test("a reviewed head stays approvable while the default branch advances on the same file", async (t) => {
  const w = await fixture(t);
  const seen = await reviewedWithVerify(w);
  const base = advanceSameFile(w, true);
  // Repeated previews keep the plan the person is looking at.
  for (let i = 0; i < 2; i++) {
    const again = w.plan();
    assert.equal(again.id, seen.id);
    assert.equal(git(w.tree.path, "rev-parse", "HEAD"), seen.head);
    assert.ok(approvalItem(w), "the approval item stays while main advances");
  }
  assert.ok(!w.events().some((e) => e.kind === "delivery.progress" && e.stage === "updating"));
  w.approve(seen.id);
  const approval = approvedDelivery(w.events(), w.thread);
  assert.ok(approval);
  w.run();
  assert.equal(w.view().delivery?.stage, "checks", JSON.stringify(w.view().delivery));
  await until(
    () =>
      w
        .events()
        .some(
          (e) =>
            e.kind === "verify.finished" &&
            e.ok === true &&
            w
              .events()
              .some((s) => s.seq === e.started && s.approval === approval.seq && s.base === base),
        ),
    10000,
  );
  for (let i = 0; i < 3 && w.view().state !== "done"; i++) w.run();
  assert.equal(w.view().state, "done", JSON.stringify(w.view().delivery));
  // The approved head itself reaches the default branch, merged with the newer base.
  assert.equal(git(w.repo, "merge-base", "--is-ancestor", seen.head, "origin/trunk"), "");
  assert.equal(git(w.repo, "merge-base", "--is-ancestor", base, "origin/trunk"), "");
  assert.equal(w.events().filter((e) => e.kind === "delivery.approved").length, 1);
});

test("a review recorded during fetch keeps the preview head awaiting approval", async (t) => {
  const w = await fixture(t);
  const seen = w.plan();
  w.advance("unrelated");
  // Record the review inside the real fetch call without relying on process timing.
  const original = childProcess.spawnSync;
  let inserted = false;
  try {
    childProcess.spawnSync = new Proxy(original, {
      apply(target, receiver, args) {
        const result = Reflect.apply(target, receiver, args);
        if (!inserted && args[0] === "git" && args[1]?.[2] === "fetch") {
          inserted = true;
          reviewed(w, seen.head);
        }
        return result;
      },
    });
    syncBuiltinESMExports();
    const again = w.plan();
    assert.ok(inserted);
    assert.equal(again.head, seen.head);
  } finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), seen.head);
  assert.ok(approvalItem(w));
});

test("a conflict after approval immediately returns to its worker without another preview", async (t) => {
  const w = await fixture(t);
  const seen = await reviewedWithVerify(w);
  advanceSameFile(w, false);
  assert.equal(w.plan().id, seen.id);
  w.approve(seen.id);
  w.run();
  assert.equal(approvedDelivery(w.events(), w.thread), undefined);
  assert.equal(approvalItem(w), undefined);
  assert.equal(w.remote(), "");
  assert.equal(w.events().filter((e) => e.deliveryConflict === true).length, 1);
  assert.equal(
    w.events().findLast((e) => e.stage === "conflict")?.approval,
    w.events().findLast((e) => e.kind === "delivery.approved")?.seq,
  );
  assert.equal(w.view().delivery?.stage, "conflict");
  assert.match(git(w.tree.path, "ls-files", "-u"), /out.txt/);
});

test("without a configured check, overlapping files still need a new plan", async (t) => {
  const w = await fixture(t);
  const seen = w.plan();
  reviewed(w, seen.head);
  advanceSameFile(w, true);
  assert.equal(w.plan().id, seen.id);
  w.approve(seen.id);
  w.run();
  assert.equal(approvedDelivery(w.events(), w.thread), undefined);
  assert.equal(w.view().delivery?.reason, "納品先と変更ファイルが重なっています");
  assert.equal(w.remote(), "");
});

for (const retry of [false, true]) {
  test("held overlap without verify needs one explicit preview before reapproval, retry=" + retry, async (t) => {
    const w = await fixture(t, '@casm {"kind":"hold.request","reason":"確認"}\n');
    const seen = w.plan();
    reviewed(w, seen.head);
    w.approve(seen.id);
    const base = advanceSameFile(w, true);
    w.run();
    assert.equal(w.view().delivery?.reason, "納品先と変更ファイルが重なっています");
    assert.equal(approvedDelivery(w.events(), w.thread), undefined);
    w.run();
    assert.equal(prepareDelivery(w.dir, "demo", w.thread, w.env, true).head, seen.head);
    if (retry) {
      append(w.dir, "demo", {
        kind: "delivery.prepare",
        origin: "hub",
        thread: w.thread,
        waiting: true,
        reason: "SSH 待ち",
      });
      w.run();
    } else w.plan();
    const head = git(w.tree.path, "rev-parse", "HEAD");
    assert.notEqual(head, seen.head);
    assert.equal(git(w.tree.path, "rev-parse", "HEAD^2"), base);
    assert.ok(w.view().deliveryHold);
    assert.equal(approvedDelivery(w.events(), w.thread), undefined);
    assert.equal(w.view().delivery?.review, undefined);
    reviewed(w, head);
    w.approve(w.plan().id);
    w.run();
    assert.equal(w.view().state, "done");
  });
}

test("a held preview reopens a returned conflict but leaves a clean unrelated return alone", async (t) => {
  const w = await fixture(t, '@casm {"kind":"hold.request","reason":"確認"}\n');
  const seen = w.plan();
  append(w.dir, "demo", {
    kind: "delivery.progress",
    origin: "hub",
    thread: w.thread,
    stage: "review",
    invalidated: true,
    reason: "納品先との統合で衝突しました",
  });
  w.advance("unrelated");
  assert.equal(w.plan().head, seen.head);
  const base = advanceSameFile(w, false);
  assert.throws(() => w.plan(), /衝突解消中/);
  assert.equal(w.view().delivery?.stage, "conflict");
  assert.equal(git(w.tree.path, "rev-parse", "MERGE_HEAD"), base);
  assert.match(git(w.tree.path, "ls-files", "-u"), /out.txt/);
});
