import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { eventBody } from "../src/project/body.ts";
import { deriveThread } from "../src/project/derive.ts";
import { threadText } from "../src/project/render.ts";
import { putVerifyScreenshot } from "../src/project/files.ts";
import { runHub } from "../src/project/hub.ts";
import { ingestTurn } from "../src/project/ingest.ts";
import { append, readEvents, type Event } from "../src/project/store.ts";
import { newThread, recordLookup } from "../src/project/thread.ts";
import { requireRecord } from "../src/run.ts";
import { readRecord, saveRecord } from "../src/state.ts";
import { parentRecord } from "./helpers.ts";
import { hubOnce, projectBox, settle } from "./project-helpers.ts";

const READY =
  '@casm {"kind":"state","state":"review_ready","reason":"確認済み","finding":"修正済みです。変更は不要です。","evidence":"対象のテストが通りました。","unchecked":"実機は未確認です。","next":"追加作業はありません。"}';
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("image")]);

function coordinator(dir: string) {
  const record = requireRecord(dir, parentRecord(dir, null));
  record.project = { name: "demo", role: "coordinator", thread: "coord" };
  saveRecord(dir, record);
  append(dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: "coord",
    casmId: record.casmId,
    handle: record.aliases[0],
    role: "coordinator",
    mode: "read-only",
  });
  return (line: object) => {
    assert.ok(ingestTurn(dir, record, "@casm " + JSON.stringify(line), "done", null, false).ok);
    return readEvents(dir, "demo").findLast(
      (e) => e.kind === "thread.requested" || e.kind === "protocol.rejected",
    )!;
  };
}

function shelve(dir: string, about: string, origin: "hub" | "agent", tainted?: boolean) {
  const seq = readEvents(dir, "demo").length + 100;
  const started: Event = {
    v: 1,
    seq,
    at: new Date().toISOString(),
    kind: "verify.started",
    origin: "hub",
    about,
    commit: "c",
  };
  const put = putVerifyScreenshot(dir, "demo", started, PNG);
  return append(dir, "demo", {
    ...put,
    origin,
    ...(tainted === undefined ? {} : { tainted }),
  });
}

test("a review asked read-only starts in a worktree with the reviewed thread's own images", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  box.setResult(READY);
  const target = await newThread(box.dir, box.env, {
    project: "demo",
    agent: "codex",
    brief: "対象",
    origin: "human",
  });
  await settle(box.dir);
  const verify = shelve(box.dir, target.thread, "hub");
  const clean = shelve(box.dir, target.thread, "agent", false);
  shelve(box.dir, target.thread, "agent");
  const say = coordinator(box.dir);
  const request = say({
    kind: "thread.new",
    routeReason: "テスト",
    agent: "codex",
    title: "レビュー",
    brief: "読む",
    mode: "read-only",
    work: "review",
    after: [target.thread],
  });
  assert.equal(request.kind, "thread.requested");
  assert.equal(request.mode, "worktree");
  assert.notEqual(request.tainted, true);
  assert.deepEqual(
    request.attachments?.map((a) => a.name),
    [clean.path, verify.path].map((p) => String(p).split("/").at(-1)),
  );
  // Without a review kind the requested mode stays as written, with nothing attached.
  const plain = say({
    kind: "thread.new",
    work: "impl",
    routeReason: "テスト",
    agent: "codex",
    title: "調査",
    brief: "読む",
    mode: "read-only",
    after: [target.thread],
  });
  assert.equal(plain.mode, "read-only");
  assert.equal(plain.attachments, undefined);
});

test("a review skips all images of a tainted thread unless explicitly requested", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const say = coordinator(box.dir);
  const target = "t-12345678";
  const clean = "t-87654321";
  for (const thread of [target, clean])
    append(box.dir, "demo", { kind: "thread.created", origin: "hub", thread });
  const other = shelve(box.dir, clean, "hub");
  shelve(box.dir, target, "agent", false);
  append(box.dir, "demo", {
    kind: "turn.finished",
    origin: "hub",
    thread: target,
    tainted: true,
    taintSource: "direct",
  });
  const verify = shelve(box.dir, target, "hub");
  const later = shelve(box.dir, target, "agent", false);
  const review = {
    kind: "thread.new",
    routeReason: "テスト",
    agent: "codex",
    title: "レビュー",
    brief: "読む",
    work: "review",
    after: [target, clean],
  };
  const request = say(review);
  assert.equal(request.kind, "thread.requested");
  assert.deepEqual(
    request.attachments?.map((a) => a.name),
    [String(other.path).split("/").at(-1)],
  );
  assert.match(String(request.brief), /自動添付.*files/);
  shelve(box.dir, target, "agent", true);
  const excluded = say({ ...review, after: [target] });
  assert.equal(excluded.kind, "thread.requested");
  assert.equal(excluded.attachments, undefined);
  const explicit = say({ ...review, files: [verify.path, later.path] });
  assert.equal(explicit.kind, "thread.requested");
  assert.equal(explicit.tainted, true);
  assert.equal(explicit.taintSource, "inherited");
  assert.equal(explicit.brief, review.brief);
  assert.deepEqual(
    explicit.attachments?.map((a) => a.name),
    [verify.path, later.path].map((p) => String(p).split("/").at(-1)),
  );
  // The coordinator hears of each automatic skip; an explicit files request skips nothing.
  const notices = readEvents(box.dir, "demo").filter((e) => e.kind === "review.images.skipped");
  assert.deepEqual(
    notices.map((e) => [e.about, e.skipped]),
    [
      [request.seq, [target]],
      [excluded.seq, [target]],
    ],
  );
});

test("a review tells of a tainted image older than the four it attached", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const say = coordinator(box.dir);
  const target = "t-12345678";
  const clean = "t-87654321";
  for (const thread of [target, clean])
    append(box.dir, "demo", { kind: "thread.created", origin: "hub", thread });
  const old = shelve(box.dir, target, "hub");
  append(box.dir, "demo", {
    kind: "turn.finished",
    origin: "hub",
    thread: target,
    tainted: true,
    taintSource: "direct",
  });
  const recent = [1, 2, 3, 4, 5].map(() => shelve(box.dir, clean, "hub"));
  const request = say({
    kind: "thread.new",
    routeReason: "テスト",
    agent: "codex",
    title: "レビュー",
    brief: "読む",
    work: "review",
    after: [target, clean],
  });
  assert.equal(request.kind, "thread.requested");
  assert.notEqual(request.tainted, true);
  const names = request.attachments?.map((a) => a.name) ?? [];
  assert.deepEqual(
    names,
    recent
      .slice(1)
      .toReversed()
      .map((p) => String(p.path).split("/").at(-1)),
  );
  assert.ok(!names.includes(String(old.path).split("/").at(-1)!));
  assert.match(String(request.brief), /自動添付から外しました/);
  const events = readEvents(box.dir, "demo");
  const notice = events.find((e) => e.kind === "review.images.skipped");
  assert.equal(notice?.origin, "hub");
  assert.equal(notice?.thread, "coord");
  assert.equal(notice?.about, request.seq);
  assert.deepEqual(notice?.skipped, [target]);
  // It reaches the coordinator with what to do, and nobody else.
  const lookup = recordLookup(box.dir);
  assert.ok(deriveThread(events, "coord", lookup).undelivered.some((e) => e.seq === notice!.seq));
  assert.ok(
    !deriveThread(events, target, lookup).undelivered.some((e) => e.seq === notice!.seq),
  );
  const text = eventBody(notice!, new Map(), new Map(), events).text;
  assert.match(text, new RegExp(`${target}.*自動添付から外した.*thread\\.send の files`));
});

test("a review that changed nothing closes on its report; the hand-started work it reviews stays", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  box.setResult(READY);
  const target = await newThread(box.dir, box.env, {
    project: "demo",
    agent: "codex",
    brief: "対象",
    origin: "human",
  });
  await settle(box.dir);
  const say = coordinator(box.dir);
  const request = say({
    kind: "thread.new",
    routeReason: "テスト",
    agent: "codex",
    title: "レビュー",
    brief: "読む",
    work: "review",
    after: [target.thread],
  });
  const sweep = async () => {
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    return readEvents(box.dir, "demo");
  };
  const reviewOf = (events: Event[]) =>
    events.find((e) => e.kind === "thread.created" && e.requestSeq === request.seq);
  const closedOf = (events: Event[]) => events.filter((e) => e.kind === "thread.closed");
  let created: Event | undefined;
  for (let i = 0; i < 5 && !created; i++) {
    const found = reviewOf(await sweep());
    if (found && recordLookup(box.dir)(String(found.casmId))?.status === "done") created = found;
  }
  assert.ok(created);
  assert.equal(created.mode, "worktree");
  const tree = readRecord(box.dir, String(created.casmId)).worktree!;
  assert.ok(tree);
  // A file left in the worktree is a change: the review waits like any other branch.
  assert.deepEqual(closedOf(readEvents(box.dir, "demo")), []);
  const left = join(tree.path, "note.md");
  writeFileSync(left, "メモ");
  assert.deepEqual(closedOf(await sweep()), []);
  unlinkSync(left);
  const events = await sweep();
  const closed = closedOf(events);
  // The reviewed thread changed nothing either, but stays open while the review waits on it.
  assert.deepEqual(
    closed.map((e) => [e.thread, e.unchanged, e.auto]),
    [[created.thread, true, true]],
  );
  assert.equal(closed[0]!.verdict, undefined);
  assert.ok(
    events.some(
      (e) => e.kind === "report" && e.thread === "coord" && e.about === created.thread,
    ),
  );
  assert.ok(!events.some((e) => e.kind === "verify.started" && e.about === created.thread));
  assert.match(threadText([closed[0]!]), /作業ブランチに変更がないため報告の受領で終了/);
  // Nothing waits on the reviewed thread any more, but it was started by hand with no kind of
  // work recorded, so its empty branch still waits for the coordinator.
  assert.deepEqual(
    closedOf(await sweep()).map((e) => [e.thread, e.unchanged, e.auto]),
    [[created.thread, true, true]],
  );
});
