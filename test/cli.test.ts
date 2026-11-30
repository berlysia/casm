import assert from "node:assert/strict";
import { test } from "node:test";
import { cli, sandbox } from "./helpers.ts";
import type { SessionOutput } from "../src/run.ts";

test(
  "entrypoint spawn/status/wait/resume/ls use fake CLI and isolated state",
  { timeout: 5000 },
  async () => {
    const box = sandbox();
    try {
      const spawned = await cli(
        box.env,
        ["spawn", "claude", "--read-only", "--", "-"],
        "hello from stdin",
      );
      assert.equal(spawned.code, 0, spawned.stderr);
      const session = JSON.parse(spawned.stdout) as SessionOutput;
      assert.equal(session.status, "done");
      assert.equal(session.result, "hello from stdin");
      const status = await cli(box.env, ["status", session.aliases[0]!]);
      assert.equal(status.code, 0, status.stderr);
      assert.deepEqual(JSON.parse(status.stdout), session);
      const waited = await cli(box.env, ["wait", session.handle]);
      assert.equal(waited.code, 0, waited.stderr);
      assert.equal((JSON.parse(waited.stdout) as SessionOutput).status, "done");
      const resumed = await cli(box.env, ["resume", session.handle, "--", "next"]);
      assert.equal(resumed.code, 0, resumed.stderr);
      assert.equal((JSON.parse(resumed.stdout) as SessionOutput).result, "next");
      const listed = await cli(box.env, ["ls", "--json"]);
      assert.equal(listed.code, 0, listed.stderr);
      assert.equal((JSON.parse(listed.stdout) as SessionOutput[]).length, 1);
    } finally {
      box.cleanup();
    }
  },
);
test(
  "CLI validates commands, options, handles and depth before launch",
  { timeout: 5000 },
  async () => {
    const box = sandbox();
    try {
      for (const args of [
        ["nope"],
        ["toString"],
        ["spawn", "claude", "--bad", "--", "hi"],
        ["status", "codex:..%2Fetc"],
        ["spawn", "claude", "--timeout", "0", "--", "hi"],
        ["spawn", "claude", "--read-only", "--in-place", "--", "hi"],
        ["prune", "--days", "-1"],
      ]) {
        const result = await cli(box.env, args);
        assert.equal(result.code, 2, result.stderr);
        assert.match(result.stderr, /usage:/);
      }
      assert.equal(
        (await cli({ ...box.env, CASM_DEPTH: "2" }, ["spawn", "claude", "--", "hi"])).code,
        6,
      );
      assert.equal(box.logs().length, 0);
    } finally {
      box.cleanup();
    }
  },
);
