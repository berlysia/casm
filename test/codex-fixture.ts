import { readFileSync } from "node:fs";

export const CODEX_FIXTURE = new URL(
  "./fixtures/codex.appserver-real-0.173.0.jsonl",
  import.meta.url,
);
// The thread a recorded `thread/read` asked for; the fixture replaces real ids with these dummies.
const FIXTURE_MISSING_ID = "00000000-0000-0000-0000-000000000002";

export type FixtureRow = {
  case: string;
  method: string;
  id: number;
  error?: { code: number; message: string };
  threadStatus?: string;
};

export function readCodexFixture(): FixtureRow[] {
  return readFileSync(CODEX_FIXTURE, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as FixtureRow);
}

// A daemon that unloaded the thread (codex-cli 0.172.0): thread/read says notLoaded, thread/resume
// loads it, and turn/start is then accepted. `<thread>` in params stands for the real thread id.
export const CODEX_UNLOADED_FIXTURE = new URL(
  "./fixtures/codex.appserver-unloaded-real-0.172.0.jsonl",
  import.meta.url,
);

export type UnloadedRow = {
  case: string;
  method: string;
  id: number;
  params: Record<string, unknown>;
  result: Record<string, unknown>;
};

export function readUnloadedCodexFixture(): UnloadedRow[] {
  return readFileSync(CODEX_UNLOADED_FIXTURE, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as UnloadedRow);
}

export function unloadedRow(name: string): UnloadedRow {
  const row = readUnloadedCodexFixture().find((r) => r.case === name);
  if (row === undefined) throw new Error(`unloaded fixture has no ${name} row`);
  return row;
}

// The error the real daemon gave for a thread that does not exist, retargeted to `threadId`.
export function realMissingError(threadId: string): { code: number; message: string } {
  const row = readCodexFixture().find((r) => r.case === "read-missing");
  if (row?.error === undefined) throw new Error("fixture has no read-missing error");
  return {
    code: row.error.code,
    message: row.error.message.split(FIXTURE_MISSING_ID).join(threadId),
  };
}
