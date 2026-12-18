import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { checkLive } from "../docs/agy-live.ts";

const command = "printf OK > first";
const id = "private-conversation";
function stream(parameters: object, status = "SUCCESS") {
  const step = {
    conversation_id: id,
    step_type: "tool",
    step_index: 2,
    tool_name: "run_command",
    tool_info: { parameters },
  };
  return [
    ...["ACTIVE", "DONE"].map((state) => ({ event: "step_update", step_update: { ...step, state } })),
    { event: "result", result: { conversation_id: id, status, response: "private-reply" } },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");
}

const source = readFileSync(new URL("../docs/agy-transcript.cjs", import.meta.url), "utf8");
function record(contents: string, redirect = false) {
  const file = join(
    "/worker/.gemini/antigravity-cli/brain",
    id,
    ".system_generated/logs/transcript.jsonl",
  );
  const fs = {
    existsSync: (path: string) => path === file,
    realpathSync: () => (redirect ? "/other" : file),
    lstatSync: () => ({ isFile: () => true }),
    readFileSync: () => contents,
  };
  return runInNewContext(source, {
    require: (name: string) => (name === "node:fs" ? fs : { join }),
    process: {
      argv: ["node", id, command],
      env: { HOME: "/worker" },
      exit: (value: number) => value,
    },
  });
}

const args = { CommandLine: command, BypassSandbox: true };
const entry = (params: object) =>
  JSON.stringify({ tool_calls: [{ name: "run_command", args: params }] });
const short = stream({ CommandLine: command });

test("agy live checks a tool call in the same conversation when the stream omits BypassSandbox", () => {
  const check = checkLive(short, 0, id, command, true, (current) => {
    assert.equal(current, id);
    return record(entry(args)) === 0 ? "transcript" : "failed";
  });
  assert.equal(check.ok, true);
  assert.match(check.detail, /bypass=transcript/);
  assert.equal(checkLive(stream(args), 0, null, command, true, () => assert.fail()).ok, true);
});

test("agy live rejects prompt text, unrelated calls, missing or non-boolean flags and redirects", () => {
  assert.equal(record(JSON.stringify({ content: entry(args) })), 12);
  assert.equal(record(entry({ ...args, CommandLine: "other" })), 12);
  for (const BypassSandbox of [false, "true", undefined]) {
    assert.equal(record(entry({ ...args, BypassSandbox })), 13);
  }
  assert.equal(record(entry(args) + "\n" + entry(args)), 14);
  assert.equal(record(entry(args), true), 11);
  assert.equal(record("invalid"), 11);
});

test("agy live never substitutes a successful exit or a marker for evidence", () => {
  const good = () => "transcript";
  for (const check of [
    checkLive(short, 0, id, command, true, () => "record-missing"),
    checkLive(stream({ ...args, BypassSandbox: false }), 0, id, command, true, good),
    checkLive("private-invalid", 0, null, command, true, good),
    checkLive(stream(args, "ERROR"), 0, id, command, true, good),
  ]) {
    assert.equal(check.ok, false);
    assert.doesNotMatch(check.detail, /private|printf/);
  }
  const result = checkLive(short, 1, "other", "different", false, good);
  assert.equal(result.ok, false);
  assert.match(
    result.detail,
    /exit=1 status=failed command=mismatch conversation=mismatch marker=failed/,
  );
});
