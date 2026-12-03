import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openSession } from "../src/open.ts";
import type { OpenOutput } from "../src/open-state.ts";
import { cli } from "./helpers.ts";
import { openBox } from "./open-helpers.ts";

const LOCAL_AGENT_MARK =
  "[casm] from=local-agent（この機械の利用者の agent セッション・自己申告）\n";

test("T2: CASM_DEPTH of 1, abc or -1 exits 6 and starts nothing; depth wins over --device", async () => {
  const { box, arrange, launches } = openBox();
  try {
    arrange();
    for (const depth of ["1", "abc", "-1"])
      await assert.rejects(
        openSession({ agent: "claude", prompt: "hi" }, { ...box.env, CASM_DEPTH: depth }, box.dir),
        { exitCode: 6 },
        depth,
      );
    await assert.rejects(
      openSession(
        { agent: "claude", prompt: "hi", device: "x" },
        { ...box.env, CASM_DEPTH: "1" },
        box.dir,
      ),
      { exitCode: 6 },
    );
    // The entrypoint wiring is exercised once as a process.
    assert.equal(
      (await cli({ ...box.env, CASM_DEPTH: "1" }, ["open", "claude", "--", "hi"])).code,
      6,
    );
    assert.equal(launches().length, 0);
  } finally {
    box.cleanup();
  }
});
test("T2: agy, --device and bad --model exit 2", async () => {
  const { box, arrange, launches } = openBox();
  try {
    arrange();
    for (const options of [
      { agent: "agy", prompt: "hi", device: "x" },
      { agent: "agy", prompt: "hi", model: "-x" },
      { agent: "claude", prompt: "hi", device: "x" },
      { agent: "claude", prompt: "hi", model: "-x" },
      { agent: "claude", prompt: "hi", model: "a b" },
    ])
      await assert.rejects(openSession(options, box.env, box.dir), { exitCode: 2 });
    assert.equal((await cli(box.env, ["open", "claude", "--model=-x", "--", "hi"])).code, 2);
    assert.equal(launches().length, 0);
  } finally {
    box.cleanup();
  }
});
test("T2: the prompt follows -- verbatim, with and without --model", async () => {
  const { box, arrange, launches } = openBox();
  try {
    arrange();
    assert.equal((await cli(box.env, ["open", "claude", "--", "--help"])).code, 0);
    // The child's stderr is a pipe, so the local-agent mark is the first line (O11).
    assert.deepEqual(launches()[0]!.args, ["--bg", "--", `${LOCAL_AGENT_MARK}--help`]);
    arrange("beefbeef");
    assert.equal((await cli(box.env, ["open", "claude", "--model", "sonnet", "--", "hi"])).code, 0);
    assert.deepEqual(launches()[1]!.args, [
      "--bg",
      "--model",
      "sonnet",
      "--",
      `${LOCAL_AGENT_MARK}hi`,
    ]);
  } finally {
    box.cleanup();
  }
});
test("T2: stdin prompt is passed as one argument", async () => {
  const { box, arrange, launches } = openBox();
  try {
    arrange();
    const result = await cli(box.env, ["open", "claude", "--", "-"], "a\n--help");
    assert.equal(result.code, 0, result.stderr);
    assert.equal(launches()[0]!.args.at(-1), `${LOCAL_AGENT_MARK}a\n--help`);
  } finally {
    box.cleanup();
  }
});
test("T2: empty and oversized prompts exit 2 without starting claude", async () => {
  const { box, arrange, launches } = openBox();
  try {
    arrange();
    assert.equal((await cli(box.env, ["open", "claude", "--", ""])).code, 2);
    assert.equal(
      (await cli(box.env, ["open", "claude", "--", "-"], "x".repeat(100 * 1024 + 1))).code,
      2,
    );
    assert.equal(
      (await cli(box.env, ["open", "claude", "--", "-"], "x".repeat(100 * 1024))).code,
      0,
    );
    assert.equal(launches().length, 1);
  } finally {
    box.cleanup();
  }
});
test("T2: --cwd symlink is resolved before launch; a non-directory exits 2", async () => {
  const { box, arrange, launches } = openBox();
  try {
    arrange();
    const real = join(box.root, "real");
    mkdirSync(real);
    symlinkSync(real, join(box.root, "link"));
    const result = await cli(box.env, [
      "open",
      "claude",
      "--cwd",
      join(box.root, "link"),
      "--",
      "hi",
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(launches()[0]!.cwd, realpathSync(real));
    assert.equal((JSON.parse(result.stdout) as OpenOutput).cwd, realpathSync(real));
    writeFileSync(join(box.root, "file"), "");
    assert.equal(
      (await cli(box.env, ["open", "claude", "--cwd", join(box.root, "file"), "--", "hi"])).code,
      2,
    );
  } finally {
    box.cleanup();
  }
});
