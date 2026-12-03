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

// The error the real daemon gave for a thread that does not exist, retargeted to `threadId`.
export function realMissingError(threadId: string): { code: number; message: string } {
  const row = readCodexFixture().find((r) => r.case === "read-missing");
  if (row?.error === undefined) throw new Error("fixture has no read-missing error");
  return {
    code: row.error.code,
    message: row.error.message.split(FIXTURE_MISSING_ID).join(threadId),
  };
}
