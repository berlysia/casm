import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { eventBody } from "../src/project/body.ts";
import {
  FLAKY_WINDOW_MS,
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

test("a test is flaky once a retry overturned its failure and another check failed it too", () => {
  const first = failure(1, "w", 0);
  const other = failure(5, "x", 3);
  // The retry of the first failure is about to pass; another thread failed the same test.
  assert.deepEqual(flakyTests([first, other], [T], first, true), [
    { ...T, checks: [5], threads: ["x"] },
  ]);
  // Without the other failure, one overturned failure is only recorded.
  assert.deepEqual(flakyTests([first], [T], first, true), []);
  // Two failures neither of which a retry overturned are not judged flaky: the branch may be
  // what broke the test.
  assert.deepEqual(flakyTests([first, other], [T], first, false), []);
  // A later failure of a test whose earlier failure a retry overturned is flaky at once.
  const history = [first, ...cleared(2, 1, 0)];
  assert.deepEqual(flakyTests(history, [T], { seq: -1, at: at(10) }), [
    { ...T, checks: [1], threads: ["w"] },
  ]);
  // The same file with another name, or outside the window, is another matter.
  assert.deepEqual(flakyTests(history, [{ ...T, name: "fast one" }], { seq: -1, at: at(1) }), []);
  const late = { seq: -1, at: new Date(Date.parse(at(0)) + FLAKY_WINDOW_MS + DAY).toISOString() };
  assert.deepEqual(flakyTests(history, [T], late), []);
  // A result recorded before the names were kept is read from its tail.
  const old = { ...failure(7, "y", 2), failedTests: undefined, tail: NODE_SUMMARY } as Event;
  assert.deepEqual(
    failedTestsOf(old).map((t) => t.name),
    ["fails top", "fails nested", "timeout"],
  );
  assert.deepEqual(failedTestsOf({ ...old, ok: true }), []);
});

test("the ledger keeps the failed tests, and a passing retry copies those of its first failure", () => {
  const first = failure(1, "w", 0);
  const other = failure(2, "x", 1);
  const retry: Event = {
    v: 1,
    seq: 3,
    at: at(1),
    origin: "agent",
    kind: "verify.retry",
    about: "w",
    failed: 1,
  };
  const started = { seq: 4, kind: "verify.started", about: "w", retry: 3 } as unknown as Event;
  const none = { failedTests: [], failedTestsMore: false };
  const record = testRecord([first, other, retry, started], started, true, none);
  assert.deepEqual(record, {
    retriedTests: [T],
    flakyTests: [{ ...T, checks: [2], threads: ["x"] }],
  });
  // A failure keeps its names; a plain pass keeps nothing.
  const plain = { ...started, retry: undefined } as Event;
  const run = { failedTests: [T], failedTestsMore: true };
  assert.deepEqual(testRecord([], plain, false, run, at(0)), {
    failedTests: [T],
    failedTestsMore: true,
  });
  assert.deepEqual(testRecord([], plain, true, none), {});
  assert.deepEqual(testRecord([], plain, false, none), {});

  // The coordinator reads both lists in the result of the retry; the run goes on.
  const finished = {
    v: 1,
    seq: 5,
    at: at(1),
    origin: "hub",
    kind: "verify.finished",
    about: "w",
    started: 4,
    retry: 3,
    ok: true,
    exitCode: 0,
    ...record,
  } as Event;
  const body = eventBody(finished, new Map(), new Map(), [first, other, retry, started, finished]);
  assert.match(body.text, /最初の検査で落ちたテスト（帳簿に記録）: test\/a\.test\.ts › slow one/);
  assert.match(body.text, /揺れているテスト（別の検査でも落ちた）: test\/a\.test\.ts › slow one/);
  assert.match(body.text, /自動取り込みは続く/);
  const unnamed = { ...finished, retriedTests: [], flakyTests: undefined } as Event;
  assert.match(
    eventBody(unnamed, new Map(), new Map(), [first, retry, started, unnamed]).text,
    /最初の検査で落ちたテストは出力から特定できなかった/,
  );
});
