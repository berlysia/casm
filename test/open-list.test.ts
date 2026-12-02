import assert from "node:assert/strict";
import { test } from "node:test";
import { saveOpenRecord } from "../src/open-state.ts";
import { cli } from "./helpers.ts";
import { openBox, record, spawnWorker } from "./open-helpers.ts";

test("T3: ls --json adds kind to workers and lists open rows in the open shape", async () => {
  const { box, arrange } = openBox();
  try {
    const worker = await spawnWorker(box);
    arrange();
    const opened = await cli(box.env, ["open", "claude", "--", "hi"]);
    assert.equal(opened.code, 0, opened.stderr);
    const listed = JSON.parse((await cli(box.env, ["ls", "--json"])).stdout) as Array<
      Record<string, unknown>
    >;
    const workerRow = listed.find((row) => row.kind === "worker")!;
    assert.deepEqual(
      Object.keys(workerRow).toSorted(),
      [...Object.keys(worker), "kind"].toSorted(),
    );
    const { kind: _kind, ...rest } = workerRow;
    assert.deepEqual(rest, worker);
    const openRow = listed.find((row) => row.kind === "open")!;
    assert.deepEqual(openRow, { ...JSON.parse(opened.stdout), status: "live" });
  } finally {
    box.cleanup();
  }
});
test("T3: ls does not call `claude agents` when no open row needs it", async () => {
  const { box, agentCalls } = openBox();
  try {
    await spawnWorker(box);
    const before = box.logs().length;
    const human = await cli(box.env, ["ls"]);
    assert.match(human.stdout, /^claude:native-test\tdone\n$/);
    assert.equal((await cli(box.env, ["ls", "--json"])).code, 0);
    saveOpenRecord(box.dir, record({ nativeId: null, aliases: [] }), false);
    assert.equal((await cli(box.env, ["ls"])).code, 0);
    assert.equal(box.logs().length, before);
    assert.equal(agentCalls().length, 0);
  } finally {
    box.cleanup();
  }
});
test("T3: an open row prints four columns with the cwd escaped", async () => {
  const { box } = openBox();
  try {
    const cwd = "a\tb\nc";
    saveOpenRecord(box.dir, record({ nativeId: null, aliases: [], cwd }), false);
    const result = await cli(box.env, ["ls"]);
    const lines = result.stdout.split("\n").filter(Boolean);
    assert.equal(lines.length, 1);
    const columns = lines[0]!.split("\t");
    assert.deepEqual(columns, ["claude-bg:abcd1234", "unknown", "claude", JSON.stringify(cwd)]);
  } finally {
    box.cleanup();
  }
});
