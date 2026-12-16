// Which tests a host check failed, read from its output, and which of them fail by chance.
//
// The output is read as it streams, so the names survive even when the kept tail is clipped.
// Two runners are understood:
// - node --test (spec reporter): the "failing tests:" summary prints `test at <file>:<l>:<c>`
//   followed by `✖ <name> (<ms>)`.
// - playwright: the summary prints `  N failed` followed by
//   `    [project] › <file>:<l>:<c> › <title>`.
// Anything else (a type check, a lint, a crashed script) names no test.
import { isAbsolute, relative } from "node:path";
import type { Event } from "./store.ts";

export type FailedTest = { file: string; name: string };

// Bounded so a run that fails everything does not bloat the ledger.
export const FAILED_TESTS_MAX = 20;
const NAME_MAX = 200;
// Two failures of one test count together only within this span.
export const FLAKY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

// oxlint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

function fileOf(location: string, cwd: string | null): string {
  let file = location.replace(/^file:\/\//, "").replace(/:\d+:\d+$/, "");
  if (cwd && isAbsolute(file)) {
    const inside = relative(cwd, file);
    if (inside && !inside.startsWith("..") && !isAbsolute(inside)) file = inside;
  }
  return file;
}

export function testKey(test: FailedTest): string {
  return `${test.file}\u0000${test.name}`;
}

export type TestScan = {
  push(chunk: string): void;
  result(): { tests: FailedTest[]; more: boolean };
};

// Line by line over a stream; a line split across chunks waits for its end.
export function scanFailedTests(cwd: string | null = null): TestScan {
  const tests = new Map<string, FailedTest>();
  let more = false;
  let partial = "";
  let nodeAt: string | null = null;
  let inPlaywright = false;
  const add = (file: string, name: string) => {
    const test = { file, name: name.trim().slice(0, NAME_MAX) };
    if (!test.file || !test.name || tests.has(testKey(test))) return;
    if (tests.size >= FAILED_TESTS_MAX) more = true;
    else tests.set(testKey(test), test);
  };
  const line = (raw: string) => {
    const text = raw.replace(ANSI, "").replace(/\r$/, "");
    if (nodeAt !== null) {
      if (text.trim() === "") return;
      const name = /^\s*✖ (.+?)(?: \([\d.]+m?s\))?\s*$/.exec(text);
      if (name) add(fileOf(nodeAt, cwd), name[1]!);
      nodeAt = null;
    }
    const at = /^\s*test at (\S+:\d+:\d+)\s*$/.exec(text);
    if (at) {
      nodeAt = at[1]!;
      return;
    }
    if (/^\s+\d+ failed\s*$/.test(text)) {
      inPlaywright = true;
      return;
    }
    if (!inPlaywright) return;
    const entry = /^\s+(?:\[[^\]]+\] › )?(\S+?:\d+:\d+) › (.+?)\s*$/.exec(text);
    if (entry) add(fileOf(entry[1]!, cwd), entry[2]!);
    else inPlaywright = false;
  };
  return {
    push(chunk) {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop()!;
      for (const text of lines) line(text);
    },
    result() {
      if (partial) line(partial);
      partial = "";
      return { tests: [...tests.values()], more };
    },
  };
}

export function parseFailedTests(text: string, cwd: string | null = null) {
  const scan = scanFailedTests(cwd);
  scan.push(text);
  return scan.result();
}

function isTest(value: unknown): value is FailedTest {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as FailedTest).file === "string" &&
    typeof (value as FailedTest).name === "string"
  );
}

// The tests a failed check named. Results recorded before the hub kept the names are read
// from their tail, which may have lost the start of the summary.
export function failedTestsOf(event: Event): FailedTest[] {
  if (event.kind !== "verify.finished" || event.ok === true) return [];
  if (Array.isArray(event.failedTests)) return event.failedTests.filter(isTest);
  return typeof event.tail === "string" ? parseFailedTests(event.tail).tests : [];
}

// The first failure a passing retry overturned: the same commit and command, another outcome.
function clearedFailures(events: Event[]): Set<number> {
  const cleared = new Set<number>();
  for (const e of events) {
    if (e.kind !== "verify.finished" || e.ok !== true || typeof e.retry !== "number") continue;
    const retry = events.find((r) => r.seq === e.retry && r.kind === "verify.retry");
    if (typeof retry?.failed === "number") cleared.add(retry.failed);
  }
  return cleared;
}

function near(a: { at: string }, b: { at: string }): boolean {
  const span = Math.abs(Date.parse(a.at) - Date.parse(b.at));
  return Number.isFinite(span) && span <= FLAKY_WINDOW_MS;
}

export type FlakyTest = FailedTest & { checks: number[]; threads: string[] };

// A test is flaky when a failure of it was overturned by a passing retry, and it failed in
// another check too (any thread or commit) within the window. `self` is the failure whose
// tests are judged: a recorded one (with its seq), or one about to be recorded (seq -1).
// `selfCleared` says a passing retry of it is about to be recorded.
export function flakyTests(
  events: Event[],
  tests: FailedTest[],
  self: { seq: number; at: string },
  selfCleared = false,
): FlakyTest[] {
  if (!tests.length) return [];
  const cleared = clearedFailures(events);
  if (selfCleared) cleared.add(self.seq);
  const failures = events.filter(
    (e) => e.kind === "verify.finished" && e.ok !== true && e.seq !== self.seq && near(e, self),
  );
  const found: FlakyTest[] = [];
  for (const test of tests) {
    const key = testKey(test);
    const others = failures.filter((e) => failedTestsOf(e).some((t) => testKey(t) === key));
    if (!others.length) continue;
    // One of the two failures must be one a retry overturned.
    if (!cleared.has(self.seq) && !others.some((e) => cleared.has(e.seq))) continue;
    found.push({
      ...test,
      checks: others.map((e) => e.seq),
      threads: [...new Set(others.map((e) => String(e.about)))],
    });
  }
  return found;
}

export function testLabel(test: FailedTest): string {
  return `${test.file} › ${test.name}`;
}
