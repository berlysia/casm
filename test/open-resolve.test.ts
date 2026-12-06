import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { OpenOutput, OpenRecord } from "../src/open-state.ts";
import { cli } from "./helpers.ts";
import { SESSION, openBox, realFixture } from "./open-helpers.ts";

test("T2: success with the real 2.1.334 fixture resolves handle and stores one record", async () => {
  const { box, setAgents, openFiles } = openBox();
  try {
    box.env.FAKE_CLAUDE_BG_STDOUT = realFixture.bgStdout;
    setAgents(realFixture.agents);
    const result = await cli(box.env, ["open", "claude", "--", "hi"]);
    assert.equal(result.code, 0, result.stderr);
    const output = JSON.parse(result.stdout) as OpenOutput;
    const sessionId = realFixture.agents[0]!.sessionId;
    assert.equal(output.handle, `claude:${sessionId}`);
    assert.equal(output.displayName, output.handle);
    assert.equal(output.nativeId, sessionId);
    assert.equal(output.kind, "open");
    assert.deepEqual(output.host, { type: "claude-bg", bgId: realFixture.agents[0]!.id });
    assert.doesNotMatch(result.stderr, /claude agents/);
    assert.equal(openFiles().filter((name) => /^[0-9a-f-]{36}\.json$/.test(name)).length, 1);
    assert.equal(openFiles().filter((name) => name.startsWith("index-")).length, 1);
  } finally {
    box.cleanup();
  }
});
test("T2: only the line starting with `backgrounded · ` gives the bgId", async () => {
  const { box, setAgents } = openBox();
  try {
    box.env.FAKE_CLAUDE_BG_STDOUT = "x backgrounded · deadbeef\nbackgrounded · abcd1234\n";
    setAgents([
      { id: "deadbeef", sessionId: "wrong-session" },
      { id: "abcd1234", sessionId: SESSION },
    ]);
    const result = await cli(box.env, ["open", "claude", "--", "hi"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal((JSON.parse(result.stdout) as OpenOutput).nativeId, SESSION);
  } finally {
    box.cleanup();
  }
});
test("T2: elements without id are skipped and the matching one still resolves", async () => {
  const { box, setAgents } = openBox();
  try {
    box.env.FAKE_CLAUDE_BG_STDOUT = "backgrounded · abcd1234\n";
    setAgents([
      { pid: 1, cwd: "/x", kind: "interactive", name: "n", sessionId: "other", status: "idle" },
      { id: "abcd1234", sessionId: SESSION },
    ]);
    const result = await cli(box.env, ["open", "claude", "--", "hi"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal((JSON.parse(result.stdout) as OpenOutput).nativeId, SESSION);
  } finally {
    box.cleanup();
  }
});
test("T2: two concurrent opens each resolve their own session", async () => {
  const { box, setAgents } = openBox();
  try {
    setAgents([
      { id: "aaaaaaaa", sessionId: "sess-a" },
      { id: "bbbbbbbb", sessionId: "sess-b" },
    ]);
    const [a, b] = await Promise.all([
      cli({ ...box.env, FAKE_CLAUDE_BG_STDOUT: "backgrounded · aaaaaaaa\n" }, [
        "open",
        "claude",
        "--",
        "a",
      ]),
      cli({ ...box.env, FAKE_CLAUDE_BG_STDOUT: "backgrounded · bbbbbbbb\n" }, [
        "open",
        "claude",
        "--",
        "b",
      ]),
    ]);
    assert.equal((JSON.parse(a.stdout) as OpenOutput).nativeId, "sess-a");
    assert.equal((JSON.parse(b.stdout) as OpenOutput).nativeId, "sess-b");
  } finally {
    box.cleanup();
  }
});
test("T2: an unresolved bgId exits 12 with an unknown, handle-less record", async () => {
  const { box, setAgents, openFiles } = openBox({ CASM_OPEN_RESOLVE_MS: "150" });
  try {
    box.env.CASM_OPEN_RESOLVE_MS = "150";
    box.env.FAKE_CLAUDE_BG_STDOUT = "backgrounded · abcd1234\n";
    setAgents([]);
    const result = await cli(box.env, ["open", "claude", "--", "hi"]);
    assert.equal(result.code, 12);
    const output = JSON.parse(result.stdout) as OpenOutput;
    assert.equal(output.handle, null);
    assert.equal(output.nativeId, null);
    assert.equal(output.status, "unknown");
    assert.equal(output.displayName, "claude-bg:abcd1234");
    assert.match(result.stderr, /abcd1234/);
    assert.match(result.stderr, /claude agents/);
    const files = openFiles();
    assert.equal(files.length, 1);
    const stored = JSON.parse(readFileSync(join(box.dir, "open", files[0]!), "utf8")) as OpenRecord;
    assert.equal(stored.nativeId, null);
    assert.deepEqual(stored.aliases, []);
  } finally {
    box.cleanup();
  }
});
test("T2: a hanging `claude agents` still ends with 12 within the deadline", async () => {
  const { box } = openBox();
  try {
    box.env.CASM_OPEN_RESOLVE_MS = "300";
    box.env.FAKE_AGENTS_MODE = "hang";
    box.env.FAKE_CLAUDE_BG_STDOUT = "backgrounded · abcd1234\n";
    const started = performance.now();
    const result = await cli(box.env, ["open", "claude", "--", "hi"]);
    assert.equal(result.code, 12);
    assert.ok(performance.now() - started < 2000);
  } finally {
    box.cleanup();
  }
});
