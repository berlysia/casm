import assert from "node:assert/strict";
import { test } from "node:test";
import { candidates, stripCandidates } from "../src/board.ts";
import { start } from "../src/run.ts";
import { boardOf, cli, line, sandbox, say, use } from "./helpers.ts";

test("candidate lines are relayed in order with exact argv, taint after a web tool", async () => {
  const events = [
    say(`前置き\n${line("a; b --tainted")}`),
    use("WebFetch", { url: "x" }),
    say(line("after")),
  ];
  const box = sandbox({ AGENT_BOARD: "b1", FAKE_EVENTS: JSON.stringify(events) });
  try {
    const record = await start(
      { agent: "claude", prompt: `answer\n${line("echoed")}`, cwd: box.root, board: "rw" },
      box.env,
      box.dir,
    );
    const relays = box.boardLogs().filter((log) => log.command === "relay");
    assert.deepEqual(relays[0]!.args, [
      `--writer=${record.casmId}`,
      "--agent=claude:native-test",
      "--harness=claude",
      "--kind=finding",
      "--body=a; b --tainted",
    ]);
    assert.deepEqual(relays[1]!.args, [
      `--writer=${record.casmId}`,
      "--agent=claude:native-test",
      "--harness=claude",
      "--tainted",
      "--kind=finding",
      "--body=after",
    ]);
    assert.equal(relays.length, 2);
    assert.equal(relays[0]!.board, "b1");
    assert.equal(relays[0]!.cwd, box.root);
    assert.deepEqual({ ...record.board!, reason: null }, boardOf({ tainted: true, written: 2 }));
    // The result (the fake echoes the prompt) drops candidate lines.
    assert(!record.result!.split("\n").some((text) => text.trim().startsWith("@agent-board ")));
    assert(record.result!.startsWith("answer"));
    const shown = JSON.parse((await cli(box.env, ["status", record.aliases[0]!])).stdout);
    assert.equal(shown.board.written, 2);
    const listed = JSON.parse((await cli(box.env, ["ls", "--json"])).stdout);
    assert.equal(listed[0].board.written, 2);
  } finally {
    box.cleanup();
  }
});

test("a timed-out worker keeps finished relays and fails", { timeout: 10000 }, async () => {
  const box = sandbox({
    AGENT_BOARD: "b1",
    FAKE_EVENTS: JSON.stringify([say(`${line("a")}\n${line("b")}`)]),
    FAKE_HANG_AFTER: "1",
    CASM_WORKER_TIMEOUT_MS: "1500",
    CASM_KILL_GRACE_MS: "100",
  });
  try {
    const record = await start(
      { agent: "claude", prompt: "p", cwd: box.root, board: "rw" },
      box.env,
      box.dir,
    );
    assert.equal(record.status, "failed");
    assert.equal(record.board!.written, 2);
  } finally {
    box.cleanup();
  }
});

test("candidate parsing and stripping", () => {
  assert.deepEqual(candidates(`  ${line("x")}  \nplain\n@agent-board []`), [
    { kind: "finding", body: "x", basis: null },
    null,
  ]);
  assert.deepEqual(candidates('@agent-board {"kind":"claim","body":"y","basis":"a.ts:1"}'), [
    { kind: "claim", body: "y", basis: "a.ts:1" },
  ]);
  assert.equal(stripCandidates(`${line("x")}\nkeep\n${line("y")}\n`), "keep");
});
