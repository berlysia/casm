import assert from "node:assert/strict";
import { test } from "node:test";
import { effectiveAccess, workerEnv } from "../src/board.ts";
import { normalizedEnv, requestEnv, stripWorkerEnv } from "../src/env.ts";
import { currentDepth } from "../src/state.ts";
import { agyEnv, withoutSecrets } from "../src/profile.ts";
import { agentMarked, isHuman, vouchedBySession } from "../src/project/human.ts";

test("worker markers veto a vouched session even before normalization", () => {
  const session = { CODEX_THREAD_ID: "session" };
  assert(vouchedBySession(session));
  for (const prefix of ["PEDUM_", "CASM_"]) {
    for (const key of ["DEPTH", "SELF", "PARENT"]) {
      const marker = { [prefix + key]: "1" };
      assert(agentMarked(marker));
      assert(!isHuman(marker, { stdin: true, stderr: true }));
      assert(!vouchedBySession({ ...session, ...marker }));
      assert(vouchedBySession({ ...session, [prefix + key]: "" }));
    }
  }
});

test("old workers, empty aliases and conflicting settings normalize idempotently", () => {
  const env = normalizedEnv({
    CASM_SELF: "codex:old",
    PEDUM_SELF: "",
    CASM_PARENT: "",
    CASM_SEND_TIMEOUT_MS: "10",
    PEDUM_SEND_TIMEOUT_MS: "20",
    CASM_TEST_CHROMIUM: "1",
  });
  assert.deepEqual(env, {
    CASM_SELF: "codex:old",
    PEDUM_SELF: "codex:old",
    CASM_SEND_TIMEOUT_MS: "20",
    PEDUM_SEND_TIMEOUT_MS: "20",
    CASM_TEST_CHROMIUM: "1",
  });
  assert.deepEqual(normalizedEnv(env), env);
});

test("depth uses the stricter value in both orders and rejects masked invalid values", () => {
  for (const [a, b] of [
    ["CASM_", "PEDUM_"],
    ["PEDUM_", "CASM_"],
  ] as const) {
    const mixed = {
      [a + "DEPTH"]: "2",
      [b + "DEPTH"]: "1",
      [a + "MAX_DEPTH"]: "3",
      [b + "MAX_DEPTH"]: "0",
    };
    assert.equal(currentDepth(mixed), 2);
    const env = normalizedEnv(mixed);
    const child = requestEnv(mixed, 3, "claude:x");
    for (const prefix of [a, b]) {
      assert.equal(env[prefix + "DEPTH"], "2");
      assert.equal(env[prefix + "MAX_DEPTH"], "0");
      assert.equal(child[prefix + "MAX_DEPTH"], "0");
    }
    for (const key of ["DEPTH", "MAX_DEPTH"]) {
      for (const bad of ["-1", "abc", "0.5", "9007199254740992"])
        assert.throws(() => normalizedEnv({ ...mixed, [a + key]: bad }), { exitCode: 6 });
    }
  }
});

test("taint survives either spelling and board limits cannot be widened or masked", () => {
  for (const [a, b] of [
    ["CASM_", "PEDUM_"],
    ["PEDUM_", "CASM_"],
  ] as const) {
    const mixed = {
      [a + "PROJECT_TAINTED"]: "1",
      [b + "PROJECT_TAINTED"]: "0",
      [a + "BOARD_ACCESS"]: "write",
      [b + "BOARD_ACCESS"]: "rw",
    };
    assert.equal(effectiveAccess("rw", mixed, "."), "write");
    for (const env of [normalizedEnv(mixed), requestEnv(mixed, 1, "unknown")]) {
      for (const prefix of [a, b]) {
        assert.equal(env[prefix + "PROJECT_TAINTED"], "1");
        assert.equal(env[prefix + "BOARD_ACCESS"], "write");
      }
    }
    assert.throws(() => normalizedEnv({ ...mixed, [a + "BOARD_ACCESS"]: "bad" }), { exitCode: 2 });
  }
});

test("strip both worker identities, restore request limits and replace stale board names", () => {
  const env = {
    CASM_SELF: "old",
    PEDUM_PARENT: "stale",
    PEDUM_MAX_DEPTH: "3",
    CASM_DEPTH: "2",
    PEDUM_BOARD: "stale",
    CASM_BOARD_ACCESS: "none",
    PEDUM_PROJECT_TAINTED: "1",
    CASM_CLOUD_PROMPT: "private",
    PATH: "/bin",
  };
  assert.deepEqual(stripWorkerEnv(env), { PATH: "/bin" });
  const child = requestEnv(env, 1, "codex:new");
  const send = requestEnv(env, 0, "unknown");
  const worker = workerEnv(env, null);
  for (const prefix of ["CASM_", "PEDUM_"]) {
    assert.equal(send[prefix + "SELF"], undefined);
    assert.equal(child[prefix + "SELF"], "codex:new");
    assert.equal(child[prefix + "PARENT"], undefined);
    assert.equal(child[prefix + "DEPTH"], "1");
    assert.equal(child[prefix + "MAX_DEPTH"], "3");
    assert.equal(child[prefix + "BOARD_ACCESS"], "none");
    assert.equal(worker[prefix + "BOARD"], undefined);
    assert.equal(worker[prefix + "BOARD_ACCESS"], "none");
  }
});

test("OpenCode and agy allow only the same six controls per prefix and keep ordinary variables", () => {
  const keep: NodeJS.ProcessEnv = { PATH: "/bin", LANG: "C" };
  const drop: NodeJS.ProcessEnv = { GITHUB_TOKEN: "fake", SSH_AUTH_SOCK: "/socket" };
  for (const prefix of ["CASM_", "PEDUM_"]) {
    for (const key of ["SELF", "PARENT", "DEPTH", "MAX_DEPTH", "BOARD", "BOARD_ACCESS"])
      keep[prefix + key] = "value";
    for (const key of ["API_TOKEN", "SECRET", "CLOUD_PROMPT", "UNKNOWN", "PROJECT_TAINTED"])
      drop[prefix + key] = "drop";
  }
  assert.deepEqual(withoutSecrets({ ...keep, ...drop }), keep);
  assert.deepEqual(agyEnv({ ...keep, ...drop, ANTIGRAVITY_HOST: "host" }), keep);
});
