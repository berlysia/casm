import assert from "node:assert/strict";
import { test } from "node:test";
import { formatHandle, parseHandle } from "../src/handle.ts";

test("handle forms round trip and reserved IDs", () => {
  assert.deepEqual(parseHandle("codex:019a-xyz"), {
    device: null,
    agent: "codex",
    nativeId: "019a-xyz",
  });
  assert.deepEqual(parseHandle("dev123/tf:5f2c-abc"), {
    device: "dev123",
    kind: "tf",
    sessionId: "5f2c-abc",
  });
  for (const value of [
    "codex:019a-xyz",
    "dev123/tf:5f2c-abc",
    "dev/claude:casm-123",
    "agy:a",
    "grok:b",
    "opencode:c",
  ]) {
    assert.equal(formatHandle(parseHandle(value)), value);
  }
});
test("invalid and traversal handles are rejected", () => {
  for (const value of [
    "gemini:abc",
    "codex:",
    "codex:a b",
    "codex:../x",
    "codex:..",
    "codex:.",
    `codex:${"x".repeat(129)}`,
    "codex:..%2F..%2Fetc",
    "../codex:a",
    "tf:abc",
    "dev/tf:..",
    "dev//codex:a",
  ]) {
    assert.throws(() => parseHandle(value), /Invalid handle/);
  }
});
