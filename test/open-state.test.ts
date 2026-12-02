import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, renameSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { findOpenRecord, saveOpenRecord } from "../src/open-state.ts";
import type { OpenOutput } from "../src/open-state.ts";
import { cli } from "./helpers.ts";
import { SESSION, openBox, record } from "./open-helpers.ts";

test("T1: open record is stored 0600 under a 0700 open/ and found by handle", () => {
  const { box } = openBox();
  try {
    saveOpenRecord(box.dir, record(), true);
    const file = join(box.dir, "open", "11111111-2222-4333-8444-555555555555.json");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(box.dir, "open")).mode & 0o777, 0o700);
    assert.deepEqual(findOpenRecord(box.dir, `claude:${SESSION}`), record());
    assert.equal(findOpenRecord(box.dir, "claude:other"), null);
  } finally {
    box.cleanup();
  }
});
test("T1: a record or open/ with unsafe permissions or a symlink is refused with 3", () => {
  const { box } = openBox();
  try {
    saveOpenRecord(box.dir, record(), true);
    const file = join(box.dir, "open", "11111111-2222-4333-8444-555555555555.json");
    chmodSync(file, 0o644);
    assert.throws(() => findOpenRecord(box.dir, `claude:${SESSION}`), { exitCode: 3 });
    chmodSync(file, 0o600);
    const elsewhere = mkdtempSync(join(box.root, "elsewhere-"));
    renameSync(join(box.dir, "open"), join(elsewhere, "open"));
    symlinkSync(join(elsewhere, "open"), join(box.dir, "open"));
    assert.throws(() => findOpenRecord(box.dir, `claude:${SESSION}`), { exitCode: 3 });
  } finally {
    box.cleanup();
  }
});
test("T1: schemaVersion 2 is listed unknown, status exits 0 as unknown, send exits 3", async () => {
  const { box, launches, agentCalls } = openBox();
  try {
    saveOpenRecord(box.dir, record({ schemaVersion: 2 }), true);
    const listed = JSON.parse((await cli(box.env, ["ls", "--json"])).stdout) as OpenOutput[];
    assert.equal(listed[0]!.status, "unknown");
    assert.equal(listed[0]!.schemaVersion, 2);
    const status = await cli(box.env, ["status", `claude:${SESSION}`]);
    assert.equal(status.code, 0, status.stderr);
    assert.equal((JSON.parse(status.stdout) as OpenOutput).status, "unknown");
    const sent = await cli(box.env, ["send", `claude:${SESSION}`, "--", "hi"]);
    assert.equal(sent.code, 3);
    assert.equal(box.logs().length, 0);
    assert.equal(launches().length + agentCalls().length, 0);
  } finally {
    box.cleanup();
  }
});
test("T1: a record without nativeId has no handle and no index", async () => {
  const { box, openFiles } = openBox();
  try {
    saveOpenRecord(box.dir, record({ nativeId: null, aliases: [] }), false);
    const listed = JSON.parse((await cli(box.env, ["ls", "--json"])).stdout) as OpenOutput[];
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.handle, null);
    assert.equal(listed[0]!.displayName, "claude-bg:abcd1234");
    assert.equal(listed[0]!.status, "unknown");
    assert.equal(openFiles().filter((name) => name.startsWith("index-")).length, 0);
  } finally {
    box.cleanup();
  }
});
