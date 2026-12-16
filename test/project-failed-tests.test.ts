import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { eventBody } from "../src/project/body.ts";
import {
  failedTestsOf,
  flakyTests,
  parseFailedTests,
  scanFailedTests,
} from "../src/project/failed-tests.ts";
import type { Event } from "../src/project/store.ts";
import { runVerifyCommand, testRecord } from "../src/project/verify.ts";

// The summary node --test (spec reporter) prints after the run, as captured from Node 26.
const NODE_SUMMARY = [
  "✖ fails top (1.315417ms)",
  "ℹ tests 3",
  "",
  "✖ failing tests:",
  "",
  "test at test/a.test.ts:4:1",
  "✖ fails top (1.315417ms)",
  "  AssertionError [ERR_ASSERTION]: 1 == 2",
  "",
  "test at file:///work/tree/test/b.test.ts:5:27",
  "\u001b[31m✖ fails nested (0.136708ms)\u001b[39m",
  "  Error: x",
  "",
  "test at test/a.test.ts:6:1",
  "✖ timeout (60.037042ms)",
  "  'test timed out after 50ms'",
].join("\n");

// Playwright's summary as the host check of this project printed it (dot reporter).
const PLAYWRIGHT_SUMMARY = [
  "    Error Context: .tmp/playwright/mechanical-sync/error-context.md",
  "",
  "  2 failed",
  "    test/web-ui/mechanical-sync.spec.ts:14:5 › mechanical sync keeps the decisions preview at 1440px ",
  "    [chromium] › test/web-ui/layout.spec.ts:30:3 › layout › fits at 390px",
  "  91 passed (53.1s)",
  "[ELIFECYCLE] Command failed with exit code 1.",
].join("\n");

test("failed tests are read from node --test and playwright summaries, by file and name", () => {
  assert.deepEqual(parseFailedTests(NODE_SUMMARY, "/work/tree"), {
    tests: [
      { file: "test/a.test.ts", name: "fails top" },
      { file: "test/b.test.ts", name: "fails nested" },
      { file: "test/a.test.ts", name: "timeout" },
    ],
    more: false,
  });
  assert.deepEqual(parseFailedTests(PLAYWRIGHT_SUMMARY).tests, [
    {
      file: "test/web-ui/mechanical-sync.spec.ts",
      name: "mechanical sync keeps the decisions preview at 1440px",
    },
    { file: "test/web-ui/layout.spec.ts", name: "layout › fits at 390px" },
  ]);
  // A type check or a crashed script names no test.
  const tsc =
    "test/x.test.ts(307,18): error TS2352: Conversion of type\n[ELIFECYCLE] Command failed with exit code 1.";
  assert.deepEqual(parseFailedTests(tsc).tests, []);
  // A line split across chunks is read once it ends.
  const scan = scanFailedTests();
  for (const piece of NODE_SUMMARY.match(/[\s\S]{1,7}/g)!) scan.push(piece);
  assert.equal(scan.result().tests.length, 3);
});

test("a run that fails everything keeps a bounded list", () => {
  const lines = Array.from({ length: 30 }, (_, i) => `test at t.test.ts:${i}:1\n✖ case ${i}`);
  const { tests, more } = parseFailedTests(lines.join("\n"));
  assert.equal(tests.length, 20);
  assert.equal(more, true);
});

test("the names survive a log far longer than the kept tail", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "casm-failed-tests-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  // A real node --test run with one failing test, then a long log after its summary.
  writeFileSync(
    join(scratch, "flaky.test.mjs"),
    `import test from "node:test";\ntest("sometimes slow", () => { throw new Error("slow"); });\n`,
  );
  // Outside this test run's context, so the inner runner prints its own summary.
  const script = `const { NODE_TEST_CONTEXT, ...env } = process.env;
  const run = require("node:child_process").spawnSync(process.execPath,
    ["--test", "flaky.test.mjs"], { stdio: "inherit", env });
  process.stderr.write("noise\\n".repeat(4000));
  process.exit(run.status);`;
  const result = await runVerifyCommand({ command: [process.execPath, "-e", script] }, scratch);
  assert.notEqual(result.exitCode, 0);
  assert.doesNotMatch(result.out.slice(-4000), /sometimes slow/);
  assert.deepEqual(result.failedTests, [{ file: "flaky.test.mjs", name: "sometimes slow" }]);
  assert.equal(result.failedTestsMore, false);
});

const T = { file: "test/a.test.ts", name: "slow one" };
const DAY = 24 * 60 * 60 * 1000;
const at = (days: number) => new Date(Date.UTC(2026, 11, 1) + days * DAY).toISOString();
function failure(seq: number, about: string, days: number, tests = [T]): Event {
  return {
    v: 1,
    seq,
    at: at(days),
    origin: "hub",
    kind: "verify.finished",
    about,
    ok: false,
    exitCode: 1,
    failedTests: tests,
  };
}
// The coordinator's retry of failure `failed` and its passing run.
function cleared(seq: number, failed: number, days: number): Event[] {
  return [
    { v: 1, seq, at: at(days), origin: "agent", kind: "verify.retry", about: "w", failed },
    {
      v: 1,
      seq: seq + 1,
      at: at(days),
      origin: "hub",
      kind: "verify.finished",
      about: "w",
      retry: seq,
      ok: true,
    },
  ];
}

test("a test is flaky only by failing and then passing on a retry of the same commit", () => {
  // Two earlier overturned failures named the test, in different threads.
  const history = [failure(1, "x", 0), ...cleared(2, 1, 0), failure(4, "y", 3), ...cleared(5, 4, 3)];
  // Failures that no retry overturned do not count, whatever thread or commit they are on.
  const plain = [failure(7, "z", 4), failure(8, "w", 5)];
  const first = failure(9, "w", 6, [T, { ...T, name: "fast one" }]);
  const all = [...history, ...plain, first];
  // The retry of the latest failure is about to pass: every test it named is flaky, with how
  // many overturned failures have named it so far, this one included.
  assert.deepEqual(flakyTests(all, failedTestsOf(first), 9), [
    { ...T, count: 3, checks: [1, 4, 9] },
    { ...T, name: "fast one", count: 1, checks: [9] },
  ]);
  // Without the earlier retries the same failures leave only this one.
  assert.deepEqual(flakyTests([...plain, first], [T], 9), [{ ...T, count: 1, checks: [9] }]);
  // A result recorded before the names were kept is read from its tail.
  const old = { ...failure(7, "y", 2), failedTests: undefined, tail: NODE_SUMMARY } as Event;
  assert.deepEqual(
    failedTestsOf(old).map((t) => t.name),
    ["fails top", "fails nested", "timeout"],
  );
  assert.deepEqual(failedTestsOf({ ...old, ok: true }), []);
});

test("the ledger keeps the failed tests, and a passing retry marks those of its first failure", () => {
  const before = [failure(1, "x", 0), ...cleared(2, 1, 0)];
  const first = failure(4, "w", 1);
  const retry: Event = {
    v: 1,
    seq: 5,
    at: at(1),
    origin: "agent",
    kind: "verify.retry",
    about: "w",
    failed: 4,
  };
  const started = { seq: 6, kind: "verify.started", about: "w", retry: 5 } as unknown as Event;
  const none = { failedTests: [], failedTestsMore: false };
  const events = [...before, first, retry, started];
  const record = testRecord(events, started, true, none);
  assert.deepEqual(record, {
    retriedTests: [T],
    flakyTests: [{ ...T, count: 2, checks: [1, 4] }],
  });
  // A failure keeps its names and judges nothing; a plain pass keeps nothing.
  const plain = { ...started, retry: undefined } as Event;
  const run = { failedTests: [T], failedTestsMore: true };
  assert.deepEqual(testRecord(events, plain, false, run), {
    failedTests: [T],
    failedTestsMore: true,
  });
  assert.deepEqual(testRecord([], plain, true, none), {});
  assert.deepEqual(testRecord([], plain, false, none), {});

  // The coordinator reads the flaky tests and their counts in the result; the run goes on.
  const finished = {
    v: 1,
    seq: 7,
    at: at(1),
    origin: "hub",
    kind: "verify.finished",
    about: "w",
    started: 6,
    retry: 5,
    ok: true,
    exitCode: 0,
    ...record,
  } as Event;
  const body = eventBody(finished, new Map(), new Map(), [...events, finished]);
  assert.match(
    body.text,
    /揺れているテスト（最初の検査で落ち、同じコミットのやり直しで通った。イベントログに記録）: test\/a\.test\.ts › slow one（これまで 2 回）/,
  );
  assert.match(body.text, /自動取り込みは続く/);
  const unnamed = { ...finished, retriedTests: [], flakyTests: undefined } as Event;
  assert.match(
    eventBody(unnamed, new Map(), new Map(), [...events, unnamed]).text,
    /最初の検査で落ちたテストは出力から特定できなかった/,
  );
});
