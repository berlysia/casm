import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claude } from "../src/adapters/claude.ts";
import { codexRolloutModel, parseCodexModelList } from "../src/models.ts";

test("codex's model/list names its default model and each model's default effort", () => {
  const catalog = parseCodexModelList([
    {
      data: [
        {
          id: "gpt-6.3-astra",
          displayName: "GPT-6.3-Astra",
          isDefault: true,
          defaultReasoningEffort: "medium",
          hidden: false,
        },
        { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", isDefault: false },
      ],
      nextCursor: "2",
    },
    { data: [{ id: "gpt-hidden", hidden: true }, { displayName: "no id" }], nextCursor: null },
  ]);
  assert.deepEqual(catalog, {
    models: [
      { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", effort: "medium" },
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
    ],
    default: { model: "gpt-6.3-astra", effort: "medium" },
  });
});

test("codex's default stays unnamed when no model, or more than one, is marked", () => {
  assert.equal(parseCodexModelList([{ data: [{ id: "a" }] }]).default, undefined);
  assert.equal(
    parseCodexModelList([
      {
        data: [
          { id: "a", isDefault: true },
          { id: "b", isDefault: true },
        ],
      },
    ]).default,
    undefined,
  );
  // A marked default without an effort names the model only.
  assert.deepEqual(parseCodexModelList([{ data: [{ id: "a", isDefault: true }] }]).default, {
    model: "a",
    effort: null,
  });
});

test("a codex session's model is read from the last turn_context of its rollout", () => {
  const home = mkdtempSync(join(tmpdir(), "casm-rollout-"));
  try {
    const id = "01a27c7e-e387-7ee3-98a9-8332503d81fd";
    const day = join(home, "sessions", "2026", "12", "16");
    mkdirSync(day, { recursive: true });
    writeFileSync(
      join(day, `rollout-2026-12-16T10-37-00-${id}.jsonl`),
      [
        JSON.stringify({ type: "session_meta", payload: { id } }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-sol" } }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.3-astra" } }),
        '{"type":"turn_context","payload":{"mo',
      ].join("\n"),
    );
    writeFileSync(join(day, "rollout-2026-12-16T10-00-00-other.jsonl"), "");
    assert.equal(codexRolloutModel(home, id), "gpt-6.3-astra");
    assert.equal(codexRolloutModel(home, "missing"), null);
    assert.equal(codexRolloutModel(join(home, "absent"), id), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("claude's init line names the model the session ran", () => {
  const output = [
    JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: "s-1",
      model: "claude-opus-5-5",
    }),
    JSON.stringify({ type: "result", session_id: "s-1", result: "ok" }),
  ].join("\n");
  assert.equal(claude.parse(output, 0).model, "claude-opus-5-5");
  const silent = JSON.stringify({ type: "result", session_id: "s-1", result: "ok" });
  assert.equal(claude.parse(silent, 0).model, undefined);
});
