import assert from "node:assert/strict";
import { test } from "node:test";
import { cli } from "./helpers.ts";
import { openBox } from "./open-helpers.ts";

test("T2: malformed or duplicate agents entries count as unresolved", async () => {
  const { box, setAgents } = openBox();
  try {
    box.env.CASM_OPEN_RESOLVE_MS = "100";
    box.env.FAKE_CLAUDE_BG_STDOUT = "backgrounded · abcd1234\n";
    for (const items of [
      [{ id: "abcd1234", sessionId: 123 }],
      [{ id: "abcd1234", sessionId: "../x" }],
      [
        { id: "abcd1234", sessionId: "s1" },
        { id: "abcd1234", sessionId: "s2" },
      ],
      { not: "an array" },
    ]) {
      setAgents(items);
      assert.equal((await cli(box.env, ["open", "claude", "--", "hi"])).code, 12);
    }
  } finally {
    box.cleanup();
  }
});
test("T2: an untrusted workspace exits 12 and leaves no record", async () => {
  const { box, openFiles } = openBox();
  try {
    box.env.FAKE_CLAUDE_BG_EXIT = "1";
    box.env.FAKE_CLAUDE_BG_STDERR = "Error: Workspace not trusted";
    const result = await cli(box.env, ["open", "claude", "--", "hi"]);
    assert.equal(result.code, 12);
    assert.match(result.stderr, /trust/);
    assert.equal(openFiles().length, 0);
  } finally {
    box.cleanup();
  }
});
test("T2: worker variables are removed from claude's environment, user variables stay", async () => {
  const { box, arrange, launches } = openBox();
  try {
    arrange();
    const result = await cli(
      {
        ...box.env,
        CASM_DEPTH: "0",
        CASM_SELF: "claude:x",
        PEDUM_PARENT: "codex:other",
        PEDUM_PROJECT_TAINTED: "1",
        PEDUM_BOARD_ACCESS: "none",
        CASM_TORIFUNE_BIN: "/x",
        CASM_OPEN_POLL_MS: "20",
      },
      ["open", "claude", "--", "hi"],
    );
    assert.equal(result.code, 0, result.stderr);
    const log = launches()[0]!;
    assert.equal(log.depth, undefined);
    assert.equal(log.self, undefined);
    assert.deepEqual(log.pedum, {});
    assert.equal(log.casmTainted, undefined);
    assert.equal(log.torifuneBin, "/x");
  } finally {
    box.cleanup();
  }
});
