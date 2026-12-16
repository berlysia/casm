import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readRecord, saveRecord } from "../src/state.ts";
import { snapshot } from "../src/worktree.ts";
import { append, policyOf, readConfig, setPolicy } from "../src/project/store.ts";
import { putFromBranch, putVerifyScreenshot, shelfBytes } from "../src/project/files.ts";
import { cleanCaptures } from "../src/project/capture-retention.ts";
import { sweep } from "../src/project/hub.ts";
import { deliveryPlan } from "../src/project/delivery.ts";
import { contentMerged } from "../src/project/content-merged.ts";
import { waitingDependencies } from "../src/project/diagnostics.ts";
import { git } from "./helpers.ts";
import { fixture } from "./project-delivery-fixture.ts";

async function superseded(t: Parameters<typeof fixture>[0], variant = "") {
  const w = await fixture(t);
  const config = readConfig(w.dir, "demo");
  setPolicy(
    w.dir,
    "demo",
    { ...policyOf(config), delivery: { mode: "auto" } },
    { assurance: "tty" },
    { ...config, policyRevision: config.policyRevision ?? 0 },
  );
  const record = readRecord(w.dir, w.casmId);
  const path = w.tree.path;
  const shot = "shots/result.png";
  mkdirSync(join(path, "shots"));
  writeFileSync(
    join(path, shot),
    variant === "fake"
      ? "text"
      : Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAfgAAAAASUVORK5CYII=",
          "base64",
        ),
  );
  writeFileSync(join(path, "upstream"), "updated\n");
  snapshot(record, w.env);
  saveRecord(w.dir, record);
  if (variant !== "unregistered") {
    const put = putFromBranch(w.dir, record, "proof.png", shot, false);
    if (typeof put === "string") assert.fail(put);
    append(w.dir, "demo", put);
  }
  git(w.other, "switch", "-c", "successor");
  copyFileSync(join(path, "out.txt"), join(w.other, "out.txt"));
  if (variant !== "partial")
    writeFileSync(join(w.other, "upstream"), variant === "overwrite" ? "other\n" : "updated\n");
  writeFileSync(join(w.other, "extra"), "successor\n");
  if (variant === "mode") chmodSync(join(w.other, "out.txt"), 0o755);
  git(w.other, "add", ".");
  git(w.other, "commit", "-m", "successor");
  git(w.other, "switch", "trunk");
  git(w.other, "merge", "--no-ff", "successor", "-m", "merge successor");
  git(w.other, "push", "origin", "trunk");
  return { ...w, record, shot, tip: git(w.other, "rev-parse", "HEAD") };
}

test("content cleanup without a remote work branch never pushes or opens a PR", async (t) => {
  const w = await superseded(t);
  const trace = join(w.root, "cleanup.trace");
  w.run({ GIT_TRACE2_EVENT: trace });
  assert.equal(w.view().state, "done");
  assert.equal(w.events().at(-1)?.verdict, "adopted");
  const commands = readFileSync(trace, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((event) => event.event === "cmd_name")
    .map((event) => event.name);
  assert.ok(commands.includes("fetch"));
  assert.ok(!commands.includes("push"));
  assert.ok(!commands.includes("commit-tree"));
  assert.equal(existsSync(join(w.bare, "calls")), false);
  assert.equal(git(w.repo, "ls-remote", "origin", "refs/heads/trunk").split("\t")[0], w.tip);
});

test("a retired screenshot proves only its exact Git blob and latest shelf receipt", async (t) => {
  const w = await superseded(t, "unregistered");
  const { dir, thread, env } = w;
  const plan = deliveryPlan(dir, "demo", thread, env);
  git(w.repo, "fetch", "origin", "trunk");
  const prove = (events = w.events()) => contentMerged(dir, "demo", thread, events, plan, w.tip, env);
  const started = append(dir, "demo", {
    kind: "verify.started", origin: "hub", thread: "coord", about: thread, commit: plan.head,
  });
  const image = readFileSync(join(w.tree.path, w.shot));
  const put = append(dir, "demo", putVerifyScreenshot(dir, "demo", started, image));
  append(dir, "demo", {
    kind: "verify.finished", origin: "hub", thread: "coord", about: thread,
    started: started.seq, ok: true, screenshot: put.path,
  });
  const before = prove();
  assert.ok(before);
  assert.equal(before.excluded[0]?.shelf, put.path);
  append(dir, "demo", { kind: "capture.retention", origin: "human", assurance: "tty", enabled: true });
  const close = append(dir, "demo", { kind: "thread.closed", origin: "hub", thread, verdict: "discarded" });
  cleanCaptures(dir, "demo", Date.parse(close.at) + 30 * 86_400_000);
  assert.equal(shelfBytes(dir, "demo", String(put.path)), null);
  assert.deepEqual(prove(), before);
  const all = w.events();
  const blobKey = before.excluded[0]!.blob.length === 64 ? "blob256" : "blob";
  for (const key of [blobKey, "sha256"])
    assert.equal(prove(all.map((e) => e.kind === "capture.retired" ? { ...e, [key]: "bad" } : e)), null);
  assert.equal(prove([...all, { ...put, seq: all.at(-1)!.seq + 1 }]), null);
});

test("a successor delivers the content, leaving only a proven shelf image", async (t) => {
  const w = await superseded(t);
  const head = w.record.worktree!.head;
  git(w.repo, "push", "origin", w.tree.branch);
  await sweep(w.dir, w.env, "demo", { once: true, maxConcurrent: 0 });
  assert.equal(w.view().state, "done", JSON.stringify(w.events().slice(-3)));
  const close = w.events().find((e) => e.kind === "thread.closed" && e.thread === w.thread)!;
  assert.equal(close.verdict, "adopted");
  assert.equal(close.cleaned, true);
  assert.deepEqual(close.merged, {
    branch: w.tree.branch,
    into: "refs/heads/trunk",
    commit: w.tip,
    contentMerged: true,
    fork: w.initial,
    excluded: [
      {
        path: w.shot,
        shelf: w.thread + "/proof.png",
        blob: git(w.repo, "rev-parse", head + ":" + w.shot),
      },
    ],
  });
  assert.equal(git(w.repo, "ls-remote", "origin", "refs/heads/trunk").split("\t")[0], w.tip);
  assert.equal(w.remote(), "");
  assert.equal(git(w.repo, "branch", "--list", w.tree.branch), "");
  assert.equal(existsSync(w.tree.path), false);
  assert.equal(readRecord(w.dir, w.casmId).worktree?.removed, true);
  const reports = w
    .events()
    .filter(
      (e) =>
        e.kind === "report" && e.about === w.thread && e.thread === "coord" && e.state === "done",
    );
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.merged, close.merged);
  assert.deepEqual(
    waitingDependencies(
      { ...w.view(), state: "waiting", after: [w.thread] },
      new Map([[w.thread, w.view()]]),
    ),
    [],
  );
});

for (const variant of [
  "overwrite",
  "partial",
  "unregistered",
  "fake",
  "mode",
  "dirty",
  "stale",
  "remote",
  "mail",
  "card",
  "running",
  "failed",
]) {
  test("content cleanup refuses " + variant, async (t) => {
    const w = await superseded(t, variant);
    if (variant === "remote")
      git(w.repo, "push", "origin", w.initial + ":refs/heads/" + w.tree.branch);
    if (variant === "stale") {
      writeFileSync(join(w.tree.path, w.shot), Buffer.from("89504e470d0a1a0a0000", "hex"));
      snapshot(w.record, w.env);
      saveRecord(w.dir, w.record);
    }
    if (variant === "dirty") writeFileSync(join(w.tree.path, "unsaved"), "keep");
    if (variant === "mail")
      append(w.dir, "demo", { kind: "message", origin: "human", thread: w.thread, text: "wait" });
    if (variant === "card")
      append(w.dir, "demo", {
        kind: "ask",
        origin: "agent",
        thread: w.thread,
        question: "wait?",
        options: [{ label: "yes", consequence: "wait" }],
      });
    if (variant === "running" || variant === "failed")
      saveRecord(w.dir, { ...w.record, status: variant });
    w.run();
    assert.ok(!w.events().some((e) => e.kind === "thread.closed" || e.contentMerged));
    assert.ok(existsSync(w.tree.path));
    assert.ok(git(w.repo, "branch", "--list", w.tree.branch));
    assert.equal(git(w.repo, "ls-remote", "origin", "refs/heads/trunk").split("\t")[0], w.tip);
  });
}

for (const stage of ["stopped", "conflict"]) {
  test("rechecks a clean review-ready thread after " + stage, async (t) => {
    const w = await superseded(t);
    append(w.dir, "demo", {
      kind: "delivery.progress",
      thread: w.thread,
      origin: "hub",
      stage,
      head: w.record.worktree!.head,
    });
    w.run();
    assert.equal(w.view().state, "done");
    assert.equal(w.events().at(-1)?.verdict, "adopted");
  });
}

for (const change of ["input", "target"]) {
  test("replay checks " + change + " again before removing anything", async (t) => {
    const w = await superseded(t);
    const plan = deliveryPlan(w.dir, "demo", w.thread, w.env);
    git(w.repo, "fetch", "origin", "trunk");
    const proof = contentMerged(w.dir, "demo", w.thread, w.events(), plan, w.tip, w.env);
    assert.ok(proof);
    append(w.dir, "demo", {
      kind: "delivery.approved",
      origin: "hub",
      auto: true,
      thread: w.thread,
      plan,
      verdict: "adopted",
      base: w.tip,
      contentMerged: proof,
      policyRevision: readConfig(w.dir, "demo").policyRevision,
    });
    if (change === "input")
      append(w.dir, "demo", { kind: "message", origin: "human", thread: w.thread, text: "wait" });
    else w.advance("out.txt");
    w.run();
    assert.equal(w.view().delivery?.stage, change === "input" ? "review" : "stopped");
    if (change === "input") assert.match(w.view().delivery!.reason!, /未配達/);
    assert.ok(!w.events().some((e) => e.kind === "thread.closed"));
    assert.equal(git(w.repo, "rev-parse", w.tree.branch), plan.head);
    assert.ok(existsSync(w.tree.path));
    assert.equal(w.remote(), "");
  });
}
