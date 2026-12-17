import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { append, type Event } from "../src/project/store.ts";
import { turnAsides } from "../src/project/web/asides.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import type { ThreadResponse } from "../src/project/web/types.ts";
import { readRecord, saveRecord, type SessionRecord } from "../src/state.ts";
import { parentRecord } from "./helpers.ts";
import { projectBox, webJson } from "./project-helpers.ts";

const finished = (seq: number, turn: number, casmId = "a"): Event => ({
  v: 1,
  seq,
  at: "2026-12-17T08:00:00Z",
  kind: "turn.finished",
  origin: "hub",
  thread: "coord",
  casmId,
  turn,
});
const lookup = (results: (string | null)[]) => (id: string) =>
  id === "a" ? ({ turns: results.map((result) => ({ result })) } as SessionRecord) : null;

test("a finished turn gives its words outside @casm lines, and nothing when it had none", () => {
  const rows = [finished(3, 1), finished(5, 2), finished(7, 3), finished(9, 4), finished(11, 1, "b")];
  const results = ["確認します。", null, ' \n@casm {"kind":"reply"}\n', '前\n  @pedum {}\u2028@casm {"kind":"x"}\n後'];
  assert.deepEqual(turnAsides(rows, rows, lookup(results)), { 3: "確認します。", 9: "前\n後" });
  assert.equal(turnAsides(rows, rows, lookup(["長".repeat(30_000)]))[3]!.length, 20_001);
});

test("words saved after the turn's end was read arrive with the next read", () => {
  const rows = [finished(3, 1)];
  assert.deepEqual(turnAsides(rows, rows, lookup([])), {});
  assert.deepEqual(turnAsides([], rows, lookup(["確認します。"])), { 3: "確認します。" });
});

test("the conversation API gives the words of a turn, also to a reader who already had its end", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const handle = parentRecord(box.dir, null);
  const record = readRecord(box.dir, handle.slice("claude:casm-".length));
  const { casmId } = record;
  const thread = "t-0123abcd";
  const common = { thread, casmId } as const;
  append(box.dir, "demo", {
    ...common,
    kind: "thread.created",
    origin: "human",
    handle,
    title: "確認",
    agent: "claude",
    role: "thread",
  });
  const end = append(box.dir, "demo", {
    ...common,
    kind: "turn.finished",
    origin: "hub",
    turn: 1,
    status: "done",
  });
  const server = createServer(
    await createWebHandler(box.dir, {
      host: "hub.test",
      owner: "owner",
      httpsPort: 443,
      port: 0,
      notify: { ntfy: null },
    }),
  );
  const read = async (query: string) =>
    (await webJson(server, `/api/p/demo/threads/${thread}${query}`)) as ThreadResponse;
  record.turns = [];
  saveRecord(box.dir, record);
  assert.equal((await read("?limit=50")).asides, undefined);
  record.turns = [
    {
      status: "done",
      result: "確認して返事します。",
      reason: null,
      startedAt: null,
      finishedAt: null,
      promptSha256: null,
      promptFirstLine: null,
    },
  ];
  saveRecord(box.dir, record);
  const asides = { [end.seq]: "確認して返事します。" };
  assert.deepEqual((await read("?limit=50")).asides, asides);
  const later = await read(`?afterSeq=${end.seq}`);
  assert.deepEqual([later.events, later.asides], [[], asides]);
  assert.deepEqual((await read("/events?limit=50")).asides, asides);
});
