import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { agy } from "../src/adapters/agy.ts";
import { claude } from "../src/adapters/claude.ts";
import { codex } from "../src/adapters/codex.ts";
import { grok } from "../src/adapters/grok.ts";
import { getAdapter } from "../src/adapters/index.ts";
import { opencode } from "../src/adapters/opencode.ts";

test("exact spawn and resume argv, tools, model and prompt preservation", () => {
  const settings = JSON.stringify({
    sandbox: { enabled: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false },
  });
  const options = {
    prompt: "hello; echo injected\nnext",
    write: false,
    nativeId: null,
    model: null,
    instructions: "worker role",
  };
  assert.deepEqual(claude.argv(options), [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--restricted",
    "--strict-mcp-config",
    "--permission-mode",
    "dontAsk",
    "--settings",
    settings,
    "--tools",
    "Read,Grep,Glob",
    "--allowedTools",
    "Read,Grep,Glob",
    "--append-system-prompt",
    "worker role",
    "--",
    options.prompt,
  ]);
  assert.deepEqual(codex.argv(options), [
    "exec",
    "--json",
    "--ignore-rules",
    "-s",
    "read-only",
    "-c",
    "sandbox_workspace_write.network_access=false",
    "--",
    options.prompt,
  ]);
  assert.deepEqual(codex.argv({ ...options, write: true, nativeId: "abc", model: "m1" }), [
    "exec",
    "resume",
    "abc",
    "--json",
    "--ignore-rules",
    "-c",
    'sandbox_mode="workspace-write"',
    "-c",
    "sandbox_workspace_write.network_access=false",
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
          assert(argv.includes("--restricted"));
          assert(argv.includes("--strict-mcp-config"));
          assert(argv.includes(write ? "Read,Grep,Glob,Edit,Write,Bash" : "Read,Grep,Glob"));
          assert(
            argv.includes(write ? "Read,Grep,Glob,Edit(./**),Write(./**),Bash" : "Read,Grep,Glob"),
          );
          if (nativeId !== null) assert(argv.includes("--resume"));
        }
      }
  const claudeEffort = claude.argv({ ...options, effort: "high" });
  assert.deepEqual(claudeEffort.slice(-4), ["--effort", "high", "--", options.prompt]);
  const codexEffortSpawn = codex.argv({ ...options, effort: "xhigh" });
  assert.deepEqual(codexEffortSpawn.slice(-4), [
    "-c",
    "model_reasoning_effort=xhigh",
    "--",
    options.prompt,
  ]);
  const codexEffortResume = codex.argv({ ...options, nativeId: "abc", effort: "max" });
  assert.deepEqual(codexEffortResume.slice(-4), [
    "-c",
    "model_reasoning_effort=max",
    "--",
    options.prompt,
  ]);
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
    instructions: "worker role",
  });
  assert.deepEqual(promptLikeFlag.slice(-2), ["--", "--help"]);
  assert.equal(
    codex.parse(`${codexOutput}\n{"type":"turn.failed","error":{"message":"rate limit"}}`, 0)
      .reason,
    "rate limit",
  );
});
const read = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
test("real CLI outputs recorded on Linux parse to ID, result and status", () => {
  // claude 2.1.332 -p --output-format json, a resumed turn.
  assert.deepEqual(claude.parse(read("claude.real-2.1.332.json"), 0), {
    nativeId: "a0fd1b1a-cb84-490a-9f3e-943c433b2590",
    result:
      "ご指示どおり、ファイル名は上に 1 回だけ書きました。この依頼はそれで完了なので、もう一度書くことはしません。",
    status: "done",
    reason: null,
  });
  // codex 0.166.0 exec resume --json; an item of type "error" is a warning, not a failed turn.
  assert.deepEqual(codex.parse(read("codex.real-0.166.0-resume.jsonl"), 0), {
    nativeId: "01a22151-8bc3-7ad1-9048-ffbe4f575cc5",
    result: "alpha.txt",
    status: "done",
    reason: null,
    // No usage: input_tokens sums the session's calls, so it is not the context size.
  });
});
test("capabilities separate supported paths from enabled paths; write is allowed only where verified", () => {
  assert.deepEqual(claude.capabilities.supports, { live: false, mailbox: true });
  assert.deepEqual(claude.capabilities.enabled, { live: false, mailbox: true });
  assert.deepEqual(codex.capabilities.supports, { live: true, mailbox: true });
  assert.deepEqual(codex.capabilities.enabled, { live: true, mailbox: true });
  assert.deepEqual(opencode.capabilities.enabled, { live: true, mailbox: true });
  assert.deepEqual(grok.capabilities.supports, { live: true, mailbox: false });
  assert.deepEqual(grok.capabilities.enabled, { live: true, mailbox: false });
  // Verified on Linux (0.166.0) and macOS (0.167.1) for Codex; Claude verified on macOS
  // (2.1.332) with --restricted + sandbox while Linux stays unverified pending re-check.
  assert.equal(codex.capabilities.writeConfined.linux.verifiedVersion, "codex-cli 0.172.0");
  assert.equal(codex.capabilities.writeConfined.darwin.verifiedVersion, "codex-cli 0.167.1");
  assert.equal(claude.capabilities.writeConfined.linux.verifiedVersion, "2.1.332 (Claude Code)");
  assert.equal(claude.capabilities.writeConfined.darwin.verifiedVersion, "2.1.332 (Claude Code)");
  assert.deepEqual(claude.capabilities.efforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(codex.capabilities.efforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(opencode.capabilities.efforts, []);
  assert.deepEqual(grok.capabilities.efforts, []);
  assert.deepEqual(agy.capabilities.efforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(agy.capabilities.supports, { live: false, mailbox: false });
  assert.deepEqual(agy.capabilities.enabled, { live: false, mailbox: false });
  assert.equal(agy.capabilities.writeConfined.linux.verifiedVersion, "1.5.21");
  assert.equal(agy.capabilities.writeConfined.darwin.verifiedVersion, "1.5.32");
  assert.equal(getAdapter("claude"), claude);
  assert.equal(getAdapter("codex"), codex);
  assert.equal(getAdapter("opencode"), opencode);
  assert.equal(getAdapter("grok"), grok);
  assert.equal(getAdapter("agy"), agy);
});
test("grok argv, parse, events and synthetic fixture", () => {
  const opts = {
    prompt: "inspect",
    write: false,
    nativeId: null,
    model: null,
    instructions: "worker role",
  };
  assert.deepEqual(grok.argv(opts), [
    "-p",
    "--output-format",
    "json",
    "--sandbox",
    "read-only",
    "--",
    "inspect",
  ]);
  assert.deepEqual(grok.argv({ ...opts, write: true, nativeId: "g-1", model: "grok-code" }), [
    "-p",
    "--output-format",
    "json",
    "--sandbox",
    "workspace",
    "-r",
    "g-1",
    "--model",
    "grok-code",
    "--",
    "inspect",
  ]);
  const grokFixture = read("grok.synthetic.json");
  assert.deepEqual(grok.parse(grokFixture, 0), {
    nativeId: "grok-test-1",
    result: "grok hello",
    status: "done",
    reason: null,
  });
  assert.deepEqual(grok.events(grokFixture), {
    nativeId: "grok-test-1",
    tools: null,
    toolUses: [],
    texts: ["grok hello"],
  });
});
test("claude stream-json from 2.1.332 parses and yields tool_use, text and init events", () => {
  // claude 2.1.332 -p --output-format stream-json --verbose --restricted --tools Read,Glob,
  // recorded on Linux; stream_event lines dropped, paths and tool output replaced.
  const output = read("claude.stream-real-2.1.332.jsonl");
  assert.deepEqual(claude.parse(output, 0), {
    nativeId: "b3ad3dc3-dffc-484e-9f60-38db7c7db42d",
    result: "OK",
    status: "done",
    reason: null,
    // The init line names the model the session ran.
    model: "claude-haiku-5-5",
  });
  const withoutResult = output
    .split("\n")
    .filter((line) => !line.includes('"type":"result"'))
    .join("\n");
  assert.equal(claude.parse(withoutResult, 0).status, "failed");
  assert.equal(claude.parse(withoutResult, 0).reason, "Claude CLI output has no result event");
  const events = output
    .split("\n")
    .filter(Boolean)
    .map((line) => claude.events(line));
  assert.deepEqual(events[0]!.tools, ["Glob", "Read"]);
  assert.equal(events[0]!.nativeId, "b3ad3dc3-dffc-484e-9f60-38db7c7db42d");
  assert.equal(events[2]!.toolUses[0]!.name, "Glob");
  assert.deepEqual(events[4]!.texts, ["OK"]);
  assert.deepEqual(events[1], { nativeId: null, tools: null, toolUses: [], texts: [] });
  assert.deepEqual(
    codex.events(
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "x" } }),
    ).texts,
    ["x"],
  );
});
test("agy real-1.5.21 stream-json parses init, tool step_update and result", () => {
  const output = read("agy.real-1.5.21.jsonl");
  assert.deepEqual(agy.parse(output, 0), {
    nativeId: "11111111-2222-3333-4444-555555555555",
    result: "Created a.txt.\nDONE\n",
    status: "done",
    reason: null,
  });
  const events = output
    .split("\n")
    .filter(Boolean)
    .map((line) => agy.events(line));
  assert.deepEqual(events[0]!.tools, ["view_file", "write_file", "edit_file", "run_command"]);
  assert.equal(events[0]!.nativeId, "11111111-2222-3333-4444-555555555555");
  assert.equal(events[2]!.toolUses[0]!.name, "write_file");
  assert.deepEqual(events[4]!.texts, []);
  assert.deepEqual(events.at(-1)!.texts, ["Created a.txt.\nDONE\n"]);
});
