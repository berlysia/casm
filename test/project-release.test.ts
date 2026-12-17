import { readRecord, saveRecord } from "../src/state.ts";
import { snapshot } from "../src/worktree.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { projectDiagnostics } from "../src/project/diagnostics.ts";
import { advanceRelease } from "../src/project/release.ts";
import {
  append,
  policyOf,
  projectPath,
  readConfig,
  setPolicy,
  setVerify,
} from "../src/project/store.ts";
import { defaultBranch } from "../src/project/git.ts";
import { startVerifies, verifiedFor, verifyKey, verifyOf } from "../src/project/verify.ts";
import { endpoint } from "../src/project/delivery.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { git, sandbox, until } from "./helpers.ts";

type Box = Awaited<ReturnType<typeof fixture>>;
function configure(w: Box, command = [process.execPath, "-e", "process.exit(0)"]) {
  const config = readConfig(w.dir, "demo");
  const release = { integration: "trunk", verified: "main", verify: { command } };
  writeFileSync(
    join(projectPath(w.dir, "demo"), "project.json"),
    JSON.stringify({ ...config, release, verify: { command: [process.execPath, "-v"] } }),
  );
  git(w.root, "--git-dir", w.bare, "update-ref", "refs/heads/main", w.initial);
  git(w.root, "--git-dir", w.bare, "symbolic-ref", "HEAD", "refs/heads/main");
  assert.equal(defaultBranch(w.repo, release, w.env), "trunk");
  return readConfig(w.dir, "demo");
}

function receipt(w: Box, commit: string) {
  append(w.dir, "demo", {
    kind: "delivery.progress",
    origin: "hub",
    stage: "merged",
    remoteId: endpoint(w.repo, w.env).remoteId,
    into: "trunk",
    commit,
  });
}
const sweep = (w: Box) => advanceRelease(w.dir, "demo", w.env);
const published = (w: Box) => git(w.root, "--git-dir", w.bare, "rev-parse", "main");
const finished = (w: Box, count: number) =>
  until(() => w.events().filter((e) => e.kind === "verify.finished").length === count, 15000);

test("release keeps the verified worker head through mechanical integration", async (t) => {
  const w = await fixture(t);
  const config = configure(w);
  const original = w.plan();
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  await finished(w, 1);
  assert.equal(verifyOf(w.events(), w.thread)?.state, "passed");
  w.advance("other");
  const plan = w.plan();
  assert.equal(plan.head, original.head);
  w.approve(plan.id);
  w.run();
  assert.equal(w.view().state, "done", JSON.stringify(w.events().slice(-2)));
  assert.equal(w.events().filter((e) => e.kind === "verify.started").length, 1);
  sweep(w);
  await finished(w, 2);
  sweep(w);
  assert.equal(published(w), git(w.root, "--git-dir", w.bare, "rev-parse", "trunk"));
});

for (const missing of ["release configuration", "verified head"] as const) {
  test(`a mechanical merge still needs an integration check without a ${missing}`, async (t) => {
    const w = await fixture(t);
    const config =
      missing === "release configuration"
        ? setVerify(w.dir, "demo", { command: [process.execPath, "-v"] })
        : configure(w);
    startVerifies(w.dir, w.env, "demo", config, [w.view()]);
    await finished(w, 1);
    const plan = w.plan();
    assert.ok(verifiedFor(w.events(), w.thread, plan.head, config));
    w.approve(plan.id);
    const base = w.advance("unrelated.txt");
    if (missing === "verified head") {
      // A later successful check for another commit cannot certify the approved head.
      const receipt = { origin: "hub", thread: "coord", about: w.thread } as const;
      const started = append(w.dir, "demo", {
        ...receipt,
        kind: "verify.started",
        commandKey: verifyKey(config.verify!),
        commit: base,
      });
      append(w.dir, "demo", {
        ...receipt,
        kind: "verify.finished",
        started: started.seq,
        ok: true,
        exitCode: 0,
      });
      assert.ok(verifiedFor(w.events(), w.thread, base, config));
      assert.ok(!verifiedFor(w.events(), w.thread, plan.head, config));
    }
    w.run();
    const check = w.events().findLast((e) => e.kind === "verify.started");
    assert.ok(check);
    assert.equal(check.base, base);
    assert.equal(git(w.repo, "rev-parse", String(check.commit) + "^2"), plan.head);
    assert.equal(w.remote(), "");
    await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 15000);
  });
}

test("release checks a clean merge when the approved changes overlap", async (t) => {
  const w = await fixture(t);
  const config = configure(w);
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  await finished(w, 1);
  const plan = w.plan();
  w.approve(plan.id);
  // Identical additions merge cleanly, but both branches changed the same path.
  copyFileSync(join(w.tree.path, "out.txt"), join(w.other, "out.txt"));
  git(w.other, "add", "out.txt");
  git(w.other, "commit", "-m", "add the same file");
  git(w.other, "push", "origin", "trunk");
  const base = git(w.other, "rev-parse", "HEAD");
  w.run();
  assert.equal(w.view().delivery?.stage, "checks");
  assert.equal(w.events().findLast((e) => e.kind === "verify.started")?.base, base);
  await finished(w, 2);
  w.run();
  assert.equal(w.view().state, "done");
  assert.equal(w.events().filter((e) => e.kind === "verify.started").length, 2);
});

test("publication finishes the running commit then checks only the newest delivery", async (t) => {
  const w = await fixture(t);
  configure(w);
  const first = w.advance("first");
  receipt(w, first);
  const pending = () => projectDiagnostics(w.dir, "demo").originChange?.releasePending;
  assert.equal(pending(), true);
  sweep(w);
  assert.equal(pending(), true);
  receipt(w, w.advance("second"));
  const last = w.advance("third");
  receipt(w, last);
  await finished(w, 1);
  sweep(w);
  assert.equal(published(w), first);
  await finished(w, 2);
  sweep(w);
  sweep(w);
  assert.equal(published(w), last);
  assert.equal(pending(), false);
  assert.deepEqual(
    w
      .events()
      .filter((e) => e.kind === "verify.started")
      .map((e) => e.commit),
    [first, last],
  );
});

test("failed release leaves main alone and tells the coordinator once", async (t) => {
  const w = await fixture(t);
  configure(w, [process.execPath, "-e", "process.exit(1)"]);
  const head = w.advance("broken");
  sweep(w);
  assert.ok(!w.events().some((e) => e.kind === "verify.started"));
  receipt(w, head);
  sweep(w);
  await finished(w, 1);
  sweep(w);
  sweep(w);
  assert.equal(published(w), w.initial);
  assert.equal(
    w
      .events()
      .filter((e) => e.kind === "message" && e.thread === "coord" && String(e.text).includes(head))
      .length,
    1,
  );
});

test("a divergent main cannot be replaced by a successful check", async (t) => {
  const w = await fixture(t);
  configure(w);
  receipt(w, w.advance("change"));
  sweep(w);
  await finished(w, 1);
  const divergent = git(w.repo, "rev-parse", "HEAD");
  git(w.repo, "push", "origin", "+HEAD:main");
  sweep(w);
  assert.equal(published(w), divergent);
  assert.ok(w.events().some((e) => e.kind === "message" && String(e.text).includes("早送り")));
});

test("release runs Playwright without a file list and propagates failure", (t) => {
  const box = sandbox();
  t.after(box.cleanup);
  const bin = join(box.root, "commands");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(
    join(bin, "pnpm"),
    '#!/bin/sh\necho "$CASM_RELEASE_UI $*"\nif [ "$2" = test:web ]; then exit "$CODE"; fi\n',
    { mode: 0o700 },
  );
  const run = (code: string) =>
    execFileSync("/bin/sh", ["test/verify-release.sh"], {
      env: { PATH: bin, CODE: code, TMPDIR: box.root },
      encoding: "utf8",
    });
  const calls = run("0").trim().split("\n");
  assert.ok(calls.includes("1 exec playwright install --only-shell chromium webkit"));
  assert.equal(calls.at(-1), "1 run test:web --workers=2");
  assert.throws(() => run("1"));
});

test("a required PR branch update reuses only a mechanically synced verification", async (t) => {
  const w = await fixture(t);
  const config = configure(w);
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  await finished(w, 1);
  const plan = w.plan();
  w.approve(plan.id);
  w.run({ WAIT_CHECKS: "1" });
  w.advance("new-file");
  w.run({ PR_BEHIND: "1" });
  w.run({ PR_REFRESH: "1" });
  assert.equal(w.view().state, "done", JSON.stringify(w.events().slice(-2)));
  assert.equal(w.events().filter((e) => e.kind === "verify.started").length, 1);
});

test("automatic direct delivery preserves unrelated changes without checking the merged tree twice", async (t) => {
  const w = await fixture(t);
  const config = configure(w);
  setPolicy(
    w.dir,
    "demo",
    { ...policyOf(config), delivery: { mode: "auto", route: "direct" } },
    { assurance: "tty" },
    { ...config, policyRevision: config.policyRevision ?? 0 },
  );
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  await finished(w, 1);
  w.advance("other");
  w.run();
  w.run();
  assert.equal(w.view().state, "done", JSON.stringify(w.events().slice(-2)));
  const tree = git(w.root, "--git-dir", w.bare, "ls-tree", "--name-only", "trunk");
  assert.match(tree, /^other$/m);
  assert.match(tree, /^out.txt$/m);
  assert.equal(w.events().filter((e) => e.kind === "verify.started").length, 1);
  assert.equal(published(w), w.initial);
});

test("release checks the resolved head once even across repeated sweeps", async (t) => {
  const w = await fixture(t);
  const config = configure(w);
  const verify = () => startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  verify();
  await finished(w, 1);
  w.advance("out.txt");
  assert.throws(() => w.plan(), /衝突/);
  writeFileSync(join(w.tree.path, "out.txt"), "resolved\n");
  const record = readRecord(w.dir, w.casmId);
  snapshot(record, w.env);
  saveRecord(w.dir, record);
  append(w.dir, "demo", {
    kind: "turn.finished",
    thread: w.thread,
    origin: "hub",
    casmId: w.casmId,
    turn: 2,
    status: "done",
  });
  append(w.dir, "demo", {
    kind: "state",
    thread: w.thread,
    origin: "agent",
    casmId: w.casmId,
    turn: 2,
    state: "review_ready",
  });
  verify();
  assert.equal(verifyOf(w.events(), w.thread)?.commit, record.worktree!.head);
  await finished(w, 2);
  verify();
  assert.equal(w.events().filter((e) => e.kind === "verify.started").length, 2);
});
