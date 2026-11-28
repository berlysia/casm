import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { claude } from "../src/adapters/claude.ts";
import { codex } from "../src/adapters/codex.ts";
import { getAdapter } from "../src/adapters/index.ts";

test("exact spawn and resume argv, tools, model and prompt preservation", () => {
  const settings = JSON.stringify({
    sandbox: { enabled: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false },
  });
  const options = {
    prompt: "hello; echo injected\nnext",
    write: false,
    nativeId: null,
    model: null,
  };
  assert.deepEqual(claude.argv(options), [
    "-p",
    "--output-format",
    "json",
    "--permission-mode",
    "dontAsk",
    "--setting-sources",
    "user",
    "--settings",
    settings,
    "--allowedTools",
    "Read,Grep,Glob",
    "--",
    options.prompt,
  ]);
  assert.deepEqual(codex.argv(options), [
    "exec",
    "--json",
    "-s",
    "read-only",
    "--",
    options.prompt,
  ]);
  assert.deepEqual(codex.argv({ ...options, write: true, nativeId: "abc", model: "m1" }), [
    "exec",
    "resume",
    "abc",
    "--json",
    "-c",
    'sandbox_mode="workspace-write"',
    "-m",
    "m1",
    "--",
    options.prompt,
  ]);
  for (const adapter of [claude, codex])
    for (const write of [false, true])
      for (const nativeId of [null, "abc"]) {
        const argv = adapter.argv({ ...options, write, nativeId, model: "m1" });
        assert.equal(argv.at(-1), options.prompt);
        assert.equal(argv.at(-2), "--");
        assert(argv.includes(adapter === claude ? "--model" : "-m"));
        assert(
          !argv.some((arg) =>
            /--dangerously-|bypassPermissions|danger-full-access|--always-approve|--yolo/.test(arg),
          ),
        );
        if (adapter === claude) {
          assert(argv.includes(write ? "Read,Grep,Glob,Edit,Write,Bash" : "Read,Grep,Glob"));
          if (nativeId !== null) assert(argv.includes("--resume"));
        }
      }
});
test("synthetic fixture parsing, last message and failure paths", () => {
  const claudeOutput = readFileSync(
    new URL("./fixtures/claude.synthetic.json", import.meta.url),
    "utf8",
  );
  const codexOutput = readFileSync(
    new URL("./fixtures/codex.synthetic.jsonl", import.meta.url),
    "utf8",
  );
  assert.deepEqual(claude.parse(claudeOutput, 0), {
    nativeId: "claude-test-1",
    result: "hello",
    status: "done",
    reason: null,
  });
  assert.equal(claude.parse(claudeOutput.replace("false", "true"), 0).status, "failed");
  assert.deepEqual(codex.parse(codexOutput, 0), {
    nativeId: "codex-test-1",
    result: "second",
    status: "done",
    reason: null,
  });
  assert.equal(codex.parse(codexOutput, 1).status, "failed");
  // A resumed turn may not repeat thread.started; the known ID keeps it done.
  const resumed = codexOutput
    .split("\n")
    .filter((line) => !line.includes("thread.started"))
    .join("\n");
  assert.equal(codex.parse(resumed, 0).status, "failed");
  assert.deepEqual(codex.parse(resumed, 0, "codex-test-1"), {
    nativeId: "codex-test-1",
    result: "second",
    status: "done",
    reason: null,
  });
  const promptLikeFlag = claude.argv({
    prompt: "--help",
    write: false,
    nativeId: null,
    model: null,
  });
  assert.deepEqual(promptLikeFlag.slice(-2), ["--", "--help"]);
  assert.equal(
    codex.parse(`${codexOutput}\n{"type":"turn.failed","error":{"message":"rate limit"}}`, 0)
      .reason,
    "rate limit",
  );
});
test("capabilities separate supported paths from enabled paths; write remains unverified", () => {
  assert.deepEqual(claude.capabilities.supports, { live: false, mailbox: true });
  assert.deepEqual(claude.capabilities.enabled, { live: false, mailbox: false });
  assert.deepEqual(codex.capabilities.supports, { live: true, mailbox: true });
  assert.deepEqual(codex.capabilities.enabled, { live: true, mailbox: false });
  for (const adapter of [claude, codex])
    for (const os of ["linux", "darwin"] as const)
      assert.equal(adapter.capabilities.writeConfined[os].verifiedVersion, null);
  assert.equal(getAdapter("claude"), claude);
  assert.equal(getAdapter("codex"), codex);
  assert.throws(() => getAdapter("agy"), /plan-3/);
});
