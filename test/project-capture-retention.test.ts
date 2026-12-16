import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { copyFileSync, mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { deriveThread } from "../src/project/derive.ts";
import { unprepared } from "../src/project/decision-ready.ts";
import { missingUiImage } from "../src/project/adopt.ts";
import { eventBody } from "../src/project/body.ts";
import { capturePlan, cleanCaptures } from "../src/project/capture-retention.ts";
import {
  filesOf, putPreview, putVerifyScreenshot, retiredShots, reviewImages, shelfBytes, shelfRoot,
  snapshotAttachments,
} from "../src/project/files.ts";
import { append, initProject, readConfig, readEvents, type NewEvent } from "../src/project/store.ts";
import { verifyKey, verifyOf } from "../src/project/verify.ts";
import { findRecord } from "../src/state.ts";
import { parentRecord } from "./helpers.ts";

const project = "demo";
const thread = "t-11111111";
const commit = "a".repeat(40);
const verify = { command: ["check"], screenshot: true };
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAfgAAAAASUVORK5CYII=",
  "base64",
);
const day = 86_400_000;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "casm-capture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "state");
  const repo = join(root, "repo");
  mkdirSync(repo);
  initProject(dir, { name: project, repo });
  const add = (e: NewEvent) => append(dir, project, e);
  const events = () => readEvents(dir, project);
  const read = (path: string) => shelfBytes(dir, project, path);
  const plan = (now?: number) => capturePlan(dir, project, events(), now).map((e) => e.path);
  const run = (now?: number) => cleanCaptures(dir, project, now);
  const enable = (enabled = true) =>
    add({ kind: "capture.retention", origin: "human", assurance: "tty", enabled });
  add({ kind: "thread.created", thread, title: "画面", origin: "human" });
  function shot(preview = false) {
    const start = add(preview
      ? { kind: "preview.started", thread, origin: "hub", commit, request: 1 }
      : { kind: "verify.started", thread: "coord", origin: "hub", commit, about: thread, commandKey: verifyKey(verify) });
    const put = add((preview ? putPreview : putVerifyScreenshot)(dir, project, start, png));
    add(preview
      ? { kind: "preview.finished", thread, origin: "hub", commit, request: 1, ok: true, reason: put.path }
      : { kind: "verify.finished", thread: "coord", origin: "hub", about: thread, started: start.seq,
          ok: true, exitCode: 0, screenshot: put.path });
    return String(put.path);
  }
  return { dir, add, events, read, plan, run, enable, shot };
}

test("opt in, keep the newest of each kind, retain proof and immutable attachments", (t) => {
  const { dir, events, read, plan, run, enable, shot } = fixture(t);
  const old = shot();
  const [copy] = snapshotAttachments(dir, project, [old], "shelf");
  const oldPreview = shot(true);
  const checkPath = shot();
  const latest = shot(true);
  const missing = () => missingUiImage(dir, project, thread, events(), ["src/client/x.tsx"]);
  const readiness = () => {
    const view = deriveThread(events(), thread, () => null);
    view.delivery = { stage: "review", label: "", owner: "", next: "", reason: null, head: commit };
    return unprepared(events(), view, { ...readConfig(dir, project), verify });
  };
  const check = verifyOf(events(), thread);
  assert.equal(readiness(), null);
  assert.equal(missing(), false);
  assert.deepEqual(plan(), [oldPreview, old]);
  run();
  assert.deepEqual(read(old), png);
  enable();
  run();
  assert.equal(read(old), null);
  assert.equal(read(oldPreview), null);
  assert.deepEqual(read(checkPath), png);
  assert.deepEqual(read(latest), png);
  assert.deepEqual(read(copy!.id), png);
  assert.equal(missing(), false);
  assert.deepEqual(verifyOf(events(), thread), check);
  assert.equal(readiness(), null);
  assert.deepEqual(filesOf(events(), thread), [checkPath]);
  assert.deepEqual(reviewImages(events(), new Map([[thread, false]]), 5).images, [checkPath]);
  assert.equal(retiredShots(events()).get(old)?.commit, commit);
  run();
  assert.equal(events().filter((e) => e.kind === "capture.retired").length, 2);
  enable(false);
  shot(true);
  run();
  assert.deepEqual(read(latest), png);
});

test("a retry report keeps the flaky test and the retired screenshot's commit together", (t) => {
  const { events, shot, enable, run } = fixture(t);
  const path = shot();
  shot();
  enable();
  run();
  const all = events();
  const finished = all.find((e) => e.kind === "verify.finished" && e.screenshot === path)!;
  const failed = { file: "test/ui.test.ts", name: "layout" };
  const report = eventBody(
    { ...finished, retriedTests: [failed], flakyTests: [{ ...failed, count: 2 }] },
    new Map(),
    new Map(),
    all,
  );
  assert.match(report.text, /layout（これまで 2 回）/);
  assert.ok(report.text.includes("撮影画像は片付け済み（版 " + commit + "）"));
  assert.ok(!report.text.includes(path));
});

for (const adopted of [true, false]) {
  test("closed, adopted=" + adopted + ": exact 3 and 30 day boundaries", (t) => {
    const { dir, events, add, read, plan, run, enable, shot } = fixture(t);
    enable();
    const old = shot(true);
    const latest = shot();
    const close = add({ kind: "thread.closed", origin: "hub", thread,
      ...(adopted ? { verdict: "adopted", merged: { commit } } : { verdict: "discarded" }) });
    const at = Date.parse(close.at);
    assert.deepEqual(plan(at + 3 * day - 1), []);
    run(at + 3 * day);
    assert.equal(read(old), null);
    assert.deepEqual(read(latest), adopted ? null : png);
    assert.deepEqual(plan(at + 30 * day - 1), []);
    run(at + 30 * day);
    assert.equal(read(latest), null);
    assert.equal(missingUiImage(dir, project, thread, events(), ["client/app.tsx"]), false);
    assert.deepEqual(reviewImages(events(), new Map([[thread, false]]), 5).images, []);
  });
}

test("open card, answer and pending delivery", (t) => {
  const { add, plan, shot } = fixture(t);
  const first = shot();
  shot();
  const card = add({ kind: "ask", origin: "agent", thread, question: "どちらにしますか", options: [] });
  assert.deepEqual(plan(), []);
  add({ kind: "card.answered", origin: "human", thread, card: "c-" + card.seq, option: 0 });
  assert.deepEqual(plan(), [first]);
  add({ kind: "delivery.progress", origin: "hub", thread, stage: "conflict" });
  assert.deepEqual(plan(), []);
});

test("a card in another conversation protects a closed thread's image until answered", (t) => {
  const { add, read, run, enable, shot } = fixture(t);
  enable();
  const named = shot();
  const other = shot();
  const close = add({ kind: "thread.closed", origin: "hub", thread, verdict: "adopted", merged: { commit } });
  const card = add({ kind: "ask", origin: "agent", thread: "coord", question: named, options: [] });
  const due = Date.parse(close.at) + 3 * day;
  run(due);
  assert.deepEqual(read(named), png);
  assert.equal(read(other), null);
  add({ kind: "card.answered", origin: "human", thread: "coord", card: "c-" + card.seq, option: 0 });
  run(due);
  assert.equal(read(named), null);
});

for (const recipient of ["coord", "worker", "notice"]) {
  test("an undelivered message protects only the named capture until delivery: " + recipient, (t) => {
    const { add, events, plan, read, run, enable, shot } = fixture(t);
    enable();
    const named = shot();
    const other = shot();
    const latest = shot();
    const seqs = deriveThread(events(), "coord", () => null).undelivered.map((e) => e.seq);
    add({ kind: "delivered", origin: "hub", thread: "coord", seqs });
    assert.deepEqual(plan(), [other, named]);

    const target = recipient === "coord" ? "coord" : "t-22222222";
    if (target !== "coord")
      add({ kind: "thread.created", origin: "human", thread: target, title: "確認" });
    const message = add({
      kind: "message",
      thread: target,
      text: "この画像を確認してください。「" + named + "」",
      ...(recipient === "coord"
        ? { origin: "human" as const }
        : { origin: "agent" as const, from: "coord", notice: recipient === "notice" }),
    });
    assert.deepEqual(plan(), [other]);
    run();
    assert.deepEqual(read(named), png);
    assert.equal(read(other), null);
    add({ kind: "delivered", origin: "hub", thread: target, seqs: [message.seq] });
    assert.deepEqual(plan(), [named]);
    run();
    assert.equal(read(named), null);
    assert.deepEqual(read(latest), png);
  });
}

for (const route of ["coord", "dependency", "waiter"]) {
  test("an undelivered report protects only captures named in quoted posts: " + route, (t) => {
    const { dir, add, events, plan, read, run, enable, shot } = fixture(t);
    enable();
    const earlier = shot();
    const last = shot();
    const alreadySent = shot();
    const latest = shot();
    const worker = "t-22222222";
    const recipient = route === "dependency" ? worker : "coord";
    if (route === "dependency")
      add({ kind: "thread.created", origin: "human", thread: worker, after: [thread] });
    const report = { kind: "report", origin: "hub", thread: recipient, about: thread, state: "review_ready" } as const;
    add({ kind: "post", origin: "agent", thread, text: alreadySent });
    add(report);
    for (const id of new Set(["coord", recipient])) {
      const seqs = deriveThread(events(), id, () => null).undelivered.map((e) => e.seq);
      add({ kind: "delivered", origin: "hub", thread: id, seqs });
    }
    add({ kind: "post", origin: "agent", thread, text: "確認用 " + earlier.split("/")[1] });
    add({ kind: "post", origin: "agent", thread, text: "結果 " + last });
    let pending;
    if (route === "waiter") {
      const { casmId } = findRecord(dir, parentRecord(dir, null))!;
      const turn = { thread: worker, casmId, turn: 1 };
      add({ kind: "thread.created", origin: "human", thread: worker, casmId });
      add({ kind: "state", origin: "agent", ...turn, state: "blocked", waitFor: thread });
      add({ kind: "turn.finished", origin: "hub", ...turn, status: "done" });
      pending = add({ ...report, about: worker, state: "blocked", casmId, turn: 1 });
    } else {
      pending = add(report);
    }
    assert.deepEqual(plan(), [alreadySent]);
    run();
    assert.equal(read(alreadySent), null);
    assert.deepEqual(read(earlier), png);
    assert.deepEqual(read(last), png);
    add({ kind: "delivered", origin: "hub", thread: recipient, seqs: [pending.seq] });
    assert.deepEqual(plan(), [last, earlier]);
    run();
    assert.equal(read(earlier), null);
    assert.equal(read(last), null);
    assert.deepEqual(read(latest), png);
  });
}

test("a capture after closure never enters the closed thread's cleanup", (t) => {
  const { add, read, run, enable, shot } = fixture(t);
  enable();
  const before = shot();
  const close = add({ kind: "thread.closed", origin: "hub", thread, verdict: "discarded" });
  const after = shot(true);
  run(Date.parse(close.at) + 3 * day);
  assert.deepEqual(read(before), png);
  run(Date.parse(close.at) + 30 * day);
  assert.equal(read(before), null);
  assert.deepEqual(read(after), png);
});

test("post-approval conflict keeps checks through re-review outside the decision queue", (t) => {
  const { add, plan, shot } = fixture(t);
  const old = shot();
  shot();
  const approval = add({ kind: "delivery.approved", origin: "human", thread, plan: { head: commit } });
  add({ kind: "delivery.progress", origin: "hub", thread, stage: "conflict", approval: approval.seq });
  add({ kind: "delivery.progress", origin: "hub", thread, stage: "review" });
  assert.deepEqual(plan(), []);
  add({ kind: "delivery.approved", origin: "human", thread, plan: { head: commit } });
  assert.deepEqual(plan(), [old]);
});

test("a ledger append while checking the PNG stops the entire stale cleanup", (t) => {
  const { add, events, plan, read, run, enable, shot } = fixture(t);
  enable();
  const old = shot();
  const other = shot();
  shot();
  assert.deepEqual(plan(), [other, old]);
  // Insert a real card during planning, without racing a second process against the lock.
  const original = fs.readSync;
  let inserted = false;
  try {
    fs.readSync = new Proxy(original, {
      apply(target, receiver, args) {
        const count = Reflect.apply(target, receiver, args);
        if (!inserted && Buffer.isBuffer(args[1]) && args[1].equals(png)) {
          inserted = true;
          add({ kind: "ask", thread, origin: "agent", question: "確認しますか", options: [] });
        }
        return count;
      },
    });
    syncBuiltinESMExports();
    run();
  } finally {
    fs.readSync = original;
    syncBuiltinESMExports();
  }
  assert.ok(inserted);
  assert.deepEqual(read(old), png);
  assert.deepEqual(read(other), png);
  assert.equal(retiredShots(events()).size, 0);
});

test("leave unknown, changed, duplicate, agent and symlink entries alone", (t) => {
  const { dir, add, plan, shot, run, enable, read } = fixture(t);
  enable();
  const changed = shot();
  const duplicate = shot();
  const shelf = shelfRoot(dir, project);
  writeFileSync(join(shelf, changed), Buffer.alloc(png.length));
  add({ kind: "file.put", thread, origin: "agent", path: duplicate });
  const agent = thread + "/verify-900.png";
  copyFileSync(join(shelf, duplicate), join(shelf, agent));
  add({ kind: "file.put", thread, origin: "agent", path: agent });
  const unknown = thread + "/verify-901.png";
  copyFileSync(join(shelf, duplicate), join(shelf, unknown));
  const link = shot();
  const original = join(shelf, link + ".saved");
  renameSync(join(shelf, link), original);
  symlinkSync(original, join(shelf, link));
  shot();
  assert.deepEqual(plan(), []);
  run();
  for (const path of [duplicate, agent, unknown]) assert.deepEqual(read(path), png);
  assert.deepEqual(read(changed), Buffer.alloc(png.length));
  assert.throws(() => read(link));
});

test("unrecorded loss is not retirement, and a preview alone is not delivery evidence", (t) => {
  const { dir, events, shot, run, enable } = fixture(t);
  const path = shot();
  writeFileSync(join(shelfRoot(dir, project), path), "invalid");
  shot(true);
  enable();
  run();
  assert.equal(retiredShots(events()).size, 0);
  assert.equal(missingUiImage(dir, project, thread, events(), ["client/app.tsx"]), true);
});

test("a card elsewhere protects the named picture, and an ambiguous closure preserves all", (t) => {
  const { add, plan, shot } = fixture(t);
  const named = shot();
  const other = shot();
  shot();
  add({ kind: "ask", thread: "coord", origin: "agent", question: named, options: [] });
  assert.deepEqual(plan(), [other]);
  const close = add({ kind: "thread.closed", origin: "hub", thread, verdict: "adopted" });
  assert.deepEqual(plan(Date.parse(close.at) + 31 * day), []);
});
