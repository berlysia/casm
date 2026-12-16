import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { eventBody } from "../src/project/body.ts";
import { cardsOf, deriveAll, reviewReport, visible } from "../src/project/derive.ts";
import { deliveryCandidate, runHub } from "../src/project/hub.ts";
import { ingestTurn } from "../src/project/ingest.ts";
import { check } from "../src/project/protocol.ts";
import { reviewEvents, reviewHook } from "../src/project/review-hook.ts";
import { append, projectPath, readConfig, readEvents, setVerify } from "../src/project/store.ts";
import { resetHostCheckQueue } from "../src/project/host-check.ts";
import { recordTarget } from "../src/project/human.ts";
import type { Event, ProjectConfig } from "../src/project/store.ts";
import { coordinatorRejection } from "../src/project/thread-state.ts";
import { allThreads, newThread, recordLookup, threadView } from "../src/project/thread.ts";
import type { ThreadView } from "../src/project/types.ts";
import {
  pendingRetry,
  retryCleared,
  retryProblem,
  startVerifies,
  verifyKey,
  verifyOf,
  verifyPriorityOf,
} from "../src/project/verify.ts";
import { requireRecord } from "../src/run.ts";
import { findRecord, readRecord, saveRecord } from "../src/state.ts";
import { createWorktree, snapshot } from "../src/worktree.ts";
import { git as gitIn, parentRecord, repo, until } from "./helpers.ts";
import { fixture } from "./project-delivery-fixture.ts";
import { hubOnce, projectBox, settle } from "./project-helpers.ts";

const IDENTITY = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
Object.assign(process.env, IDENTITY);
const READY = '終えた\n@casm {"kind":"state","state":"review_ready"}';
const HEAD = "a".repeat(40);
const KEY = verifyKey({ command: ["k"] });
const CONFIG = { verify: { command: ["k"] } } as unknown as ProjectConfig;

function view(extra: Partial<ThreadView> = {}): ThreadView {
  return {
    thread: "t-00000001",
    casmId: "c",
    turns: 1,
    state: "review_ready",
    tainted: false,
    directTainted: false,
    ...extra,
  } as unknown as ThreadView;
}
function failedCheck(extra: Record<string, unknown> = {}): Event[] {
  return [
    {
      seq: 1,
      kind: "verify.started",
      about: "t-00000001",
      commit: HEAD,
      commandKey: KEY,
      ...extra,
    },
    {
      seq: 2,
      kind: "verify.finished",
      about: "t-00000001",
      started: 1,
      ok: false,
      exitCode: null,
      reason: "timed out after 900s",
    },
  ] as unknown as Event[];
}
// A complete ledger record, as the hub writes it.
function ev(seq: number, kind: string, fields: Partial<Event> = {}): Event {
  return { v: 1, seq, at: "2026-12-16T00:00:00Z", kind, origin: "hub", ...fields };
}
const retried = (seq: number, commit = HEAD) =>
  ({
    seq,
    kind: "verify.retry",
    about: "t-00000001",
    commit,
    commandKey: KEY,
    failed: 2,
    reason: "時間切れ",
  }) as unknown as Event;

test("the retry line needs a thread, a full head and a one-line reason, for the coordinator only", () => {
  const ok = { kind: "verify.retry", thread: "t-00000001", head: HEAD, reason: "時間切れ" };
  assert.deepEqual(check(ok, "coordinator"), ok);
  assert.equal(check(ok, "thread"), "verify.retry is not allowed for a thread");
  assert.equal(check({ ...ok, head: "abc1234" }, "coordinator"), "bad head: length 7 (40-64)");
  assert.equal(check({ ...ok, head: "G".repeat(40) }, "coordinator"), "bad head: full commit hash");
  assert.equal(check({ ...ok, reason: "  " }, "coordinator"), "bad reason: blank");
  assert.equal(check({ ...ok, reason: "一\n二" }, "coordinator"), "newline not allowed in reason");
  assert.equal(
    check({ ...ok, reason: "長".repeat(301) }, "coordinator"),
    "bad reason: length 301 (1-300)",
  );
  const missing = { kind: "verify.retry", thread: "t-00000001", head: HEAD };
  assert.equal(check(missing, "coordinator"), "missing reason");
});

test("only the latest failed check of the current head may be retried, once per commit and command", () => {
  const events = failedCheck();
  const accepted = retryProblem(events, view(), HEAD, HEAD, CONFIG);
  assert.equal(typeof accepted, "object");
  assert.equal((accepted as { failed: Event }).failed.seq, 2);
  assert.equal((accepted as { commandKey: string }).commandKey, KEY);

  assert.equal(retryProblem(events, view(), HEAD, "b".repeat(40), CONFIG), "stale verify head");
  assert.equal(retryProblem(events, view(), HEAD, null, CONFIG), "stale verify head");
  assert.equal(retryProblem(events, view({ state: "working" }), HEAD, HEAD, CONFIG), "thread busy");
  const none = {} as ProjectConfig;
  assert.equal(retryProblem(events, view(), HEAD, HEAD, none), "verify not configured");
  // The command changed since the failure: the hub checks the new command by itself.
  const other = { verify: { command: ["other"] } } as unknown as ProjectConfig;
  assert.equal(retryProblem(events, view(), HEAD, HEAD, other), "no failed verify for head");
  // External material: the check runs only after the person's approval.
  assert.equal(
    retryProblem(events, view({ directTainted: true, tainted: true }), HEAD, HEAD, CONFIG),
    "verify needs approval",
  );
  // A pass, a run still going and an approval-bound check are not retried.
  const passed = [...events];
  passed[1] = { ...passed[1]!, ok: true };
  assert.equal(retryProblem(passed, view(), HEAD, HEAD, CONFIG), "no failed verify for head");
  assert.equal(retryProblem(events.slice(0, 1), view(), HEAD, HEAD, CONFIG), "verify running");
  assert.equal(
    retryProblem(failedCheck({ approval: 9 }), view(), HEAD, HEAD, CONFIG),
    "no failed verify for head",
  );
  // Once asked, the same commit and command cannot be asked again, even after another failure.
  const again = [
    ...events,
    retried(3),
    {
      seq: 4,
      kind: "verify.started",
      about: "t-00000001",
      commit: HEAD,
      commandKey: KEY,
      retry: 3,
    },
    { seq: 5, kind: "verify.finished", about: "t-00000001", started: 4, ok: false, exitCode: 1 },
  ] as unknown as Event[];
  assert.equal(retryProblem(again, view(), HEAD, HEAD, CONFIG), "verify retry used");
  for (const code of [
    "verify retry used",
    "stale verify head",
    "verify needs approval",
    "no failed verify for head",
    "verify running",
    "thread busy",
    "verify not configured",
  ])
    assert.doesNotMatch(
      coordinatorRejection({ reason: code, action: "verify.retry" } as unknown as Event),
      new RegExp(code),
    );
});

test("a retry is pending until a check starts after it, and only for its commit and command", () => {
  const events = [...failedCheck(), retried(3)];
  assert.equal(pendingRetry(events, "t-00000001", HEAD, KEY)?.seq, 3);
  assert.equal(pendingRetry(events, "t-00000001", "b".repeat(40), KEY), null);
  assert.equal(pendingRetry(events, "t-00000001", HEAD, '["other"]'), null);
  const taken = [
    ...events,
    { seq: 4, kind: "verify.started", about: "t-00000001", commit: HEAD, commandKey: KEY },
  ] as unknown as Event[];
  assert.equal(pendingRetry(taken, "t-00000001", HEAD, KEY), null);
});

test("one started check takes both a retry and a move to the front of the queue", () => {
  // The coordinator moves the thread to the front and asks for a retry of its failed check.
  const asked = [
    ...failedCheck(),
    ev(3, "verify.prioritize", { origin: "agent", thread: "t-00000001", reason: "急ぎ" }),
    retried(4),
  ];
  // Both stay open while the check waits, so the retry runs with the front place.
  assert.equal(verifyPriorityOf(asked)?.seq, 3);
  assert.equal(pendingRetry(asked, "t-00000001", HEAD, KEY)?.seq, 4);
  // Moving to the front records no wait, so it never blocks the retry.
  assert.equal(typeof retryProblem(asked.slice(0, 3), view(), HEAD, HEAD, CONFIG), "object");
  // The retried run starts once and closes both; neither carries over to a later check.
  const started = [
    ...asked,
    ev(5, "verify.started", { about: "t-00000001", commit: HEAD, commandKey: KEY, retry: 4 }),
  ];
  assert.equal(verifyPriorityOf(started), null);
  assert.equal(pendingRetry(started, "t-00000001", HEAD, KEY), null);
  // The same holds in the other order: a retry asked first, then the move to the front.
  const reversed = [
    ...failedCheck(),
    retried(3),
    ev(4, "verify.prioritize", { origin: "agent", thread: "t-00000001", reason: "急ぎ" }),
    ev(5, "verify.started", { about: "t-00000001", commit: HEAD, commandKey: KEY, retry: 3 }),
  ];
  assert.equal(verifyPriorityOf(reversed), null);
  assert.equal(pendingRetry(reversed, "t-00000001", HEAD, KEY), null);
});

test("the same failed result never returns the thread twice; the coordinator decides instead", () => {
  const events = failedCheck();
  const tree = { head: HEAD, removed: false, error: "skip" } as never;
  const first = reviewHook("", "demo", CONFIG, events, view(), tree, {});
  assert.equal(first.kind, "return");
  const [message] = reviewEvents(
    first,
    { kind: "report" } as never,
    events,
    view(),
    { ...CONFIG, autonomy: { coordinatorTurns: 10 } } as unknown as ProjectConfig,
    null,
    {},
  );
  assert.equal(message?.reviewReturn, true);
  // The return names the check it rests on.
  assert.equal(message?.verifySeq, 2);
  const later = [...events, { ...message!, seq: 3, thread: "t-00000001" } as unknown as Event];
  const second = reviewHook("", "demo", CONFIG, later, view({ turns: 2 }), tree, {});
  assert.equal(second.kind, "escalate");
  assert.match((second as { reason: string }).reason, /同じ検査結果ですでに一度差し戻しました/);
  assert.match((second as { reason: string }).reason, /verify\.retry/);
  // Only the check failed, so a passing retry may settle it.
  assert.equal((second as { verifyOnly?: boolean }).verifyOnly, true);
  // A new result (another check) may be returned again.
  const rechecked = [
    ...later,
    { seq: 4, kind: "verify.started", about: "t-00000001", commit: HEAD, commandKey: KEY },
    { seq: 5, kind: "verify.finished", about: "t-00000001", started: 4, ok: false, exitCode: 1 },
  ] as unknown as Event[];
  const third = reviewHook("", "demo", CONFIG, rechecked, view({ turns: 2 }), tree, {});
  assert.equal(third.kind, "return");
  // The turn's other problems go to the coordinator with the repeated result.
  const rejected = [
    ...later,
    {
      seq: 4,
      kind: "protocol.rejected",
      thread: "t-00000001",
      casmId: "c",
      turn: 2,
      reason: "unknown kind",
    },
  ] as unknown as Event[];
  const both = reviewHook("", "demo", CONFIG, rejected, view({ turns: 2 }), tree, {});
  assert.equal(both.kind, "escalate");
  assert.match((both as { reason: string }).reason, /同じ検査結果ですでに一度差し戻しました/);
  assert.match((both as { reason: string }).reason, /verify 失敗（exit null） timed out/);
  assert.match((both as { reason: string }).reason, /指示行の拒否: unknown kind/);
  assert.equal((both as { verifyOnly?: boolean }).verifyOnly, false);
});

// The report the hub writes for a decision that goes to the coordinator, as reviewEvents does.
function escalated(decision: ReturnType<typeof reviewHook>, events: Event[], seq: number) {
  const config = { ...CONFIG, autonomy: { coordinatorTurns: 10 } } as unknown as ProjectConfig;
  const [report] = reviewEvents(
    decision,
    { kind: "report", thread: "coord", about: "t-00000001" } as never,
    events,
    view({ turns: 2 }),
    config,
    null,
    {},
  );
  assert.equal(typeof report?.reviewIssue, "string");
  return { ...report!, seq } as unknown as Event;
}
// The coordinator's retry of the failed check (seq 2) and its passing run, after the report.
const passedRetry = (from: number): Event[] =>
  [
    { ...retried(from), failed: 2 },
    {
      seq: from + 1,
      kind: "verify.started",
      about: "t-00000001",
      commit: HEAD,
      commandKey: KEY,
      retry: from,
    },
    {
      seq: from + 2,
      kind: "verify.finished",
      about: "t-00000001",
      started: from + 1,
      retry: from,
      ok: true,
    },
  ] as unknown as Event[];

test("a passing retry settles only a report whose sole issue was the check", () => {
  const tree = { head: HEAD, removed: false, error: "skip" } as never;
  const ready = view({ turns: 2, delivery: { head: HEAD } as ThreadView["delivery"] });
  const message = {
    seq: 3,
    kind: "message",
    origin: "hub",
    reviewReturn: true,
    thread: "t-00000001",
    verifySeq: 2,
  } as unknown as Event;
  const repeated = [...failedCheck(), message];
  // The same result again, with nothing else: the retry's pass lets preparation go on.
  const alone = escalated(reviewHook("", "demo", CONFIG, repeated, ready, tree, {}), repeated, 10);
  assert.equal(alone.verifyOnly, true);
  assert.equal(retryCleared([...repeated, alone, ...passedRetry(11)], ready, alone), true);
  // The same result with a rejected line of that turn: the rejection still needs the
  // coordinator, so the retry's pass does not release the report.
  const rejected = [
    ...repeated,
    {
      seq: 4,
      kind: "protocol.rejected",
      thread: "t-00000001",
      casmId: "c",
      turn: 2,
      reason: "unknown kind",
    } as unknown as Event,
  ];
  const mixed = escalated(reviewHook("", "demo", CONFIG, rejected, ready, tree, {}), rejected, 10);
  assert.equal(mixed.verifyOnly, undefined);
  assert.equal(retryCleared([...rejected, mixed, ...passedRetry(11)], ready, mixed), false);
  // The return limit (two per thread) sends a first-time result to the coordinator too; the
  // mark follows the problems, not the path.
  const spent = [
    ...failedCheck(),
    { seq: 3, kind: "message", origin: "hub", reviewReturn: true, thread: "t-00000001" },
    { seq: 4, kind: "message", origin: "hub", reviewReturn: true, thread: "t-00000001" },
  ] as unknown as Event[];
  const first = reviewHook("", "demo", CONFIG, spent, ready, tree, {});
  assert.equal(first.kind, "return");
  const limited = escalated(first, spent, 10);
  assert.equal(limited.verifyOnly, true);
  const spentRejected = [...spent, { ...rejected.at(-1)!, seq: 5 }];
  const limitedMixed = escalated(
    reviewHook("", "demo", CONFIG, spentRejected, ready, tree, {}),
    spentRejected,
    10,
  );
  assert.equal(limitedMixed.verifyOnly, undefined);
});

test("a passing retry of the failure a report rests on lets delivery preparation go on", () => {
  // The report escalated the failed check (seq 2); the coordinator then asked for a retry.
  const report = ev(3, "report", { verifySeq: 2, reviewIssue: "同じ検査結果", verifyOnly: true });
  const after = (ok: boolean, failed = 2) =>
    [
      ...failedCheck(),
      report,
      { ...retried(4), failed },
      {
        seq: 5,
        kind: "verify.started",
        about: "t-00000001",
        commit: HEAD,
        commandKey: KEY,
        retry: 4,
      },
      { seq: 6, kind: "verify.finished", about: "t-00000001", started: 5, retry: 4, ok },
    ] as unknown as Event[];
  const ready = view({ delivery: { head: HEAD } as ThreadView["delivery"] });
  assert.equal(retryCleared(after(true), ready, report), true);
  // Still failing, a retry of another failure, or a branch that moved on: keep waiting.
  assert.equal(retryCleared(after(false), ready, report), false);
  assert.equal(retryCleared(after(true, 99), ready, report), false);
  const moved = view({ delivery: { head: "b".repeat(40) } as ThreadView["delivery"] });
  assert.equal(retryCleared(after(true), moved, report), false);
  // A plain pass (no retry) after the report is the usual path, not this one.
  const plain = [
    ...failedCheck(),
    report,
    { seq: 5, kind: "verify.started", about: "t-00000001", commit: HEAD, commandKey: KEY },
    { seq: 6, kind: "verify.finished", about: "t-00000001", started: 5, ok: true },
  ] as unknown as Event[];
  assert.equal(retryCleared(plain, ready, report), false);
  // A report whose issue held more than the check is never released by a retry.
  const { verifyOnly: _, ...mixed } = report;
  assert.equal(retryCleared(after(true), ready, mixed), false);
  // A retry asked before the report answered an earlier review, not this one.
  const early = [
    ...failedCheck(),
    { ...retried(3), failed: 2 },
    { ...report, seq: 4 },
    {
      seq: 5,
      kind: "verify.started",
      about: "t-00000001",
      commit: HEAD,
      commandKey: KEY,
      retry: 3,
    },
    { seq: 6, kind: "verify.finished", about: "t-00000001", started: 5, retry: 3, ok: true },
  ] as unknown as Event[];
  assert.equal(retryCleared(early, ready, { ...report, seq: 4 }), false);
});

function configure(box: ReturnType<typeof projectBox>, verify: unknown): void {
  const path = join(projectPath(box.dir, "demo"), "project.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), verify }));
}
async function nth(dir: string, thread: string, n: number): Promise<Event> {
  for (let i = 0; i < 300; i++) {
    const done = readEvents(dir, "demo").filter(
      (e) => e.kind === "verify.finished" && e.about === thread,
    );
    if (done.length >= n) return done[n - 1]!;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("verify did not finish");
}
function coordinator(box: ReturnType<typeof projectBox>) {
  const handle = parentRecord(box.dir, null);
  const coord = requireRecord(box.dir, handle);
  coord.project = { name: "demo", thread: "coord", role: "coordinator" };
  coord.nativeId = coord.casmId;
  coord.cwd = box.repo;
  append(box.dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: "coord",
    role: "coordinator",
    handle,
    casmId: coord.casmId,
  });
  saveRecord(box.dir, coord);
  return (proto: object) => {
    const before = readEvents(box.dir, "demo").at(-1)!.seq;
    assert.ok(ingestTurn(box.dir, coord, "@casm " + JSON.stringify(proto), "done", null, false).ok);
    return readEvents(box.dir, "demo").filter(
      (e) => e.seq > before && (e.kind === "verify.retry" || e.kind === "protocol.rejected"),
    );
  };
}

test("a flaky failure is returned once, then retried on the coordinator's word and passes on the same commit", async () => {
  const box = projectBox(IDENTITY);
  const scratch = mkdtempSync(join(tmpdir(), "casm-retry-"));
  try {
    const marker = join(scratch, "ran");
    // The first run fails like a timeout; later runs pass on the same commit.
    configure(box, {
      command: [
        process.execPath,
        "-e",
        `const fs = require('node:fs');
        if (!fs.existsSync(${JSON.stringify(marker)})) {
          fs.writeFileSync(${JSON.stringify(marker)}, '');
          fs.writeSync(2, 'test at test/slow.test.ts:3:1\\n✖ slow test (900ms)\\n');
          process.exit(1);
        }`,
      ],
    });
    box.setResult(READY);
    const created = await newThread(
      box.dir,
      { ...box.env, ...IDENTITY, FAKE_WRITE: "out.txt" },
      { project: "demo", agent: "codex", brief: "書いて", origin: "human", mode: "worktree" },
    );
    const thread = created.thread;
    await settle(box.dir);
    await runHub(box.dir, box.env, hubOnce);
    const first = await nth(box.dir, thread, 1);
    assert.equal(first.ok, false);
    // The worker is returned once and reports review_ready again without changing the branch.
    for (let i = 0; i < 4; i++) {
      await runHub(box.dir, box.env, hubOnce);
      await settle(box.dir);
    }
    let events = readEvents(box.dir, "demo");
    const returns = events.filter((e) => e.reviewReturn === true && e.thread === thread);
    assert.equal(returns.length, 1);
    assert.equal(returns[0]!.verifySeq, first.seq);
    assert.equal(events.filter((e) => e.kind === "verify.started").length, 1);
    const issue = events.findLast(
      (e) => e.kind === "report" && e.about === thread && typeof e.reviewIssue === "string",
    );
    assert.match(String(issue?.reviewIssue), /同じ検査結果ですでに一度差し戻しました/);

    const say = coordinator(box);
    const head = readRecord(box.dir, threadView(box.dir, "demo", thread).casmId!).worktree!.head;
    const [stale] = say({ kind: "verify.retry", thread, head: "b".repeat(40), reason: "時間切れ" });
    assert.equal(stale?.kind, "protocol.rejected");
    assert.equal(stale?.reason, "stale verify head");
    const [asked] = say({ kind: "verify.retry", thread, head, reason: "時間切れで変更と無関係" });
    assert.equal(asked?.kind, "verify.retry");
    assert.equal(asked?.failed, first.seq);
    assert.equal(asked?.commit, head);
    // The limit is one per commit and command, counted from the request.
    const [twice] = say({ kind: "verify.retry", thread, head, reason: "もう一度" });
    assert.equal(twice?.reason, "verify retry used");

    await runHub(box.dir, box.env, hubOnce);
    const second = await nth(box.dir, thread, 2);
    assert.equal(second.ok, true);
    assert.equal(second.retry, asked!.seq);
    events = readEvents(box.dir, "demo");
    const started = events.find((e) => e.seq === second.started)!;
    assert.equal(started.commit, head);
    assert.equal(started.retry, asked!.seq);
    assert.equal(started.holdForReview, false);
    assert.equal(verifyOf(events, thread)!.state, "passed");
    // The first failure stays in the ledger, and the result names it with the reason.
    assert.ok(events.some((e) => e.seq === first.seq && e.ok === false));
    const list = deriveAll(events, recordLookup(box.dir));
    const views = new Map(list.map((v) => [v.thread, v]));
    assert.ok(views.get("coord")!.undelivered.some((e) => e.seq === second.seq));
    const body = eventBody(second, cardsOf(visible(events)), views, events);
    assert.match(body.text, /: 通過/);
    assert.match(body.text, /同じコミットのやり直し。理由: 時間切れで変更と無関係/);
    assert.match(body.text, new RegExp(`前回の検査（seq ${first.seq}）は失敗（exit 1`));
    // The ledger names the test the first run failed, and the passing retry carries it over.
    const slow = { file: "test/slow.test.ts", name: "slow test" };
    assert.deepEqual(first.failedTests, [slow]);
    assert.deepEqual(second.retriedTests, [slow]);
    // It failed and then passed on the same commit: flaky, the first time so far.
    assert.deepEqual(second.flakyTests, [{ ...slow, count: 1, checks: [first.seq] }]);
    assert.match(
      body.text,
      /揺れているテスト（.*）: test\/slow\.test\.ts › slow test（これまで 1 回）/,
    );
    // Manual delivery: the review report still carries the repeated-result issue, yet the
    // passing retry of that very failure lets the hub prepare the delivery without a new report.
    const ready = list.find((v) => v.thread === thread)!;
    assert.equal(ready.state, "review_ready");
    assert.equal(ready.delivery?.stage, "review");
    assert.equal(typeof reviewReport(events, ready)?.reviewIssue, "string");
    assert.equal(deliveryCandidate(ready, events, readConfig(box.dir, "demo")), true);
    const before = events.filter((e) => e.seq < second.seq);
    assert.equal(deliveryCandidate(ready, before, readConfig(box.dir, "demo")), false);
    // No third run on the same head.
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    assert.equal(readEvents(box.dir, "demo").filter((e) => e.kind === "verify.started").length, 2);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    box.cleanup();
  }
});

// A worktree whose branch holds one commit beside the target branch, so the review really
// reads the diff, the shelf and the merge.
function branchTree(t: TestContext, file: string, mainEdit?: string) {
  const root = mkdtempSync(join(tmpdir(), "casm-retry-tree-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = repo(root);
  const branch = gitIn(main, "branch", "--show-current");
  const record = findRecord(root, parentRecord(root, null))!;
  const tree = createWorktree(root, main, record.casmId, process.env);
  record.mode = "worktree";
  record.write = true;
  record.cwd = tree.path;
  record.worktree = tree;
  mkdirSync(dirname(join(tree.path, file)), { recursive: true });
  writeFileSync(join(tree.path, file), "worker\n");
  snapshot(record, process.env);
  if (mainEdit) {
    mkdirSync(dirname(join(main, mainEdit)), { recursive: true });
    writeFileSync(join(main, mainEdit), "main\n");
    gitIn(main, "add", "-A");
    gitIn(main, "commit", "-qm", "advance");
  }
  const config = { ...CONFIG, defaultBranch: branch } as ProjectConfig;
  const events = failedCheck().map((e) =>
    e.kind === "verify.started" ? { ...e, commit: tree.head } : e,
  );
  return { root, tree, config, events, view: view({ casmId: record.casmId }) };
}
type Box = ReturnType<typeof branchTree>;
const decide = (box: Box, events = box.events, at = box.view) =>
  reviewHook(box.root, "demo", box.config, events, at, box.tree, process.env) as {
    kind: string;
    reason: string;
    verifyOnly?: boolean;
  };

test("a failed check beside a missing shelf image or a conflict is not its only issue", (t) => {
  // Only the check failed: the mark lets a passing retry settle the report.
  const only = decide(branchTree(t, "src/lib.ts"));
  assert.equal(only.kind, "return");
  assert.equal(only.verifyOnly, true);
  // A screen change with no image on the shelf (a hub capture puts one only on a pass).
  const screen = branchTree(t, "src/project/web/client/app.tsx");
  const image = decide(screen);
  assert.equal(image.kind, "return");
  assert.match(image.reason, /UI 変更のラスタ画像がファイル一覧にありません/);
  assert.match(image.reason, /verify 失敗/);
  assert.equal(image.verifyOnly, false);
  // A conflict with the target branch.
  const clash = branchTree(t, "README", "README");
  const conflict = decide(clash);
  assert.equal(conflict.kind, "return");
  assert.match(conflict.reason, /との衝突: README/);
  assert.notEqual(conflict.verifyOnly, true);
  // Escalated as the same result again, the report carries no mark, so the retry's pass
  // leaves delivery preparation to the coordinator.
  for (const box of [screen, clash]) {
    const message = {
      seq: 3,
      kind: "message",
      origin: "hub",
      reviewReturn: true,
      thread: "t-00000001",
      verifySeq: 2,
    } as unknown as Event;
    const repeated = [...box.events, message];
    const delivery = { head: box.tree.head } as ThreadView["delivery"];
    const ready = view({ casmId: box.view.casmId, turns: 2, delivery });
    const decision = decide(box, repeated, ready);
    assert.equal(decision.kind, "escalate");
    assert.equal(decision.verifyOnly, false);
    const report = escalated(decision as ReturnType<typeof reviewHook>, repeated, 10);
    assert.equal(report.verifyOnly, undefined);
    const after = [...repeated, report, ...passedRetry(11)].map((e) =>
      e.kind === "verify.started" || e.kind === "verify.retry"
        ? { ...e, commit: box.tree.head }
        : e,
    ) as Event[];
    assert.equal(retryCleared(after, ready, report), false);
  }
});

test("a retry waits behind an approval to the same destination, then records the flaky test", async (t) => {
  resetHostCheckQueue();
  const w = await fixture(t);
  const second = await newThread(
    w.dir,
    { ...w.env, FAKE_WRITE: "second.txt" },
    { project: "demo", origin: "human", agent: "codex", brief: "second", mode: "worktree" },
  );
  await settle(w.dir);
  // The check fails once, naming a test, whenever the test leaves the flag; otherwise it passes.
  const scratch = mkdtempSync(join(tmpdir(), "casm-retry-wait-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const flag = join(scratch, "fail-next");
  const config = setVerify(w.dir, "demo", {
    command: [
      process.execPath,
      "-e",
      `const fs = require('node:fs');
      if (fs.existsSync(${JSON.stringify(flag)})) {
        fs.unlinkSync(${JSON.stringify(flag)});
        fs.writeSync(2, 'test at test/slow.test.ts:3:1\\n✖ slow test (900ms)\\n');
        process.exit(1);
      }`,
    ],
  });
  const sweep = () => startVerifies(w.dir, w.env, "demo", config, allThreads(w.dir, "demo"));
  const secondCheck = () => verifyOf(w.events(), second.thread);
  startVerifies(w.dir, w.env, "demo", config, [w.view()]);
  await until(() => verifyOf(w.events(), w.thread)?.state === "passed", 10000);
  // The second thread's check fails before any approval.
  writeFileSync(flag, "");
  startVerifies(w.dir, w.env, "demo", config, [threadView(w.dir, "demo", second.thread)]);
  await until(() => secondCheck()?.state === "failed", 10000);
  const failed = w.events().findLast((e) => e.kind === "verify.finished")!;
  assert.deepEqual(failed.failedTests, [{ file: "test/slow.test.ts", name: "slow test" }]);
  // The first thread's delivery is approved; the coordinator asks to retry the second's check.
  w.approve(w.plan().id);
  const head = readRecord(w.dir, second.casmId).worktree!.head;
  const asked = append(w.dir, "demo", {
    kind: "verify.retry",
    origin: "agent",
    thread: "coord",
    from: "coord",
    about: second.thread,
    commit: head,
    commandKey: verifyKey(config.verify!),
    failed: failed.seq,
    reason: "時間切れ",
  });
  // Same destination: the retry waits, still pending, and the failure stays the latest result.
  sweep();
  assert.equal(secondCheck()?.state, "failed");
  assert.equal(
    pendingRetry(w.events(), second.thread, head, asked.commandKey as string)?.seq,
    asked.seq,
  );
  // Another destination: the retry runs on the same commit and passes.
  recordTarget(w.dir, "demo", second.thread, "old", { assurance: "tty" });
  sweep();
  await until(() => secondCheck()?.state === "passed", 10000);
  const passed = w.events().findLast((e) => e.kind === "verify.finished")!;
  assert.equal(passed.retry, asked.seq);
  assert.equal(w.events().find((e) => e.seq === passed.started)?.commit, head);
  assert.deepEqual(passed.flakyTests, [
    { file: "test/slow.test.ts", name: "slow test", count: 1, checks: [failed.seq] },
  ]);
});
