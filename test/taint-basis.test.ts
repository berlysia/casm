import assert from "node:assert/strict";
import { test } from "node:test";
import { collectTaint, taintingCalls, taints, type TaintBasis } from "../src/board.ts";
import { claude } from "../src/adapters/claude.ts";
import { codex } from "../src/adapters/codex.ts";
import { automaticBlock } from "../src/project/derive.ts";
import {
  directTaintReason,
  directTaints,
  ledgerBasis,
  seenLines,
  withSeen,
} from "../src/project/taint-basis.ts";
import type { Event, ThreadView } from "../src/project/types.ts";
import { event } from "./helpers.ts";

const AT = "2026-12-16T09:05:33.000Z";
const bash = (command: string, id?: string) =>
  event({ toolUses: [{ name: "Bash", input: { command }, ...(id && { id }) }] });

test("a tainting call keeps the tool, subcommand words and hosts, not arguments or secrets", () => {
  const calls = taintingCalls(
    bash(
      'gh auth status && GH_TOKEN=SECRET1 gh run list --workflow ci.yml --repo owner/private; curl -H "Authorization: Bearer SECRET2" "https://user:SECRET3@api.example.com/v1/x?key=SECRET4"',
    ),
    AT,
  );
  assert.deepEqual(calls, [
    {
      at: AT,
      tool: "Bash",
      calls: ["gh auth status", "gh run list …", "curl …"],
      targets: ["GitHub（gh）", "api.example.com"],
      outcome: "unknown",
    },
  ]);
  const others = taintingCalls(
    event({
      toolUses: [
        { name: "WebFetch", input: { url: "https://docs.example.org/a?token=SECRET5" } },
        { name: "WebSearch", input: { query: "SECRET6 internal name" } },
        { name: "mcp__notes__read", input: { id: "SECRET7" } },
        { name: "codex:some_new_tool", input: null },
        { name: "gh-api-proxy", input: { path: "SECRET8" } },
      ],
    }),
    AT,
  );
  assert.deepEqual(
    others.map((call) => [call.tool, call.targets]),
    [
      ["WebFetch", ["docs.example.org"]],
      ["WebSearch", ["Web 検索（検索語は記録しない）"]],
      ["mcp__notes__read", ["MCP サーバー notes"]],
      ["codex:some_new_tool", []],
    ],
  );
  const text = JSON.stringify([calls, others]);
  for (const secret of ["SECRET", "ci.yml", "owner/private", "Bearer", "/v1/x", "token="])
    assert.ok(!text.includes(secret), secret);
  // The record and the mark use the same rule: a call either taints and is recorded, or neither.
  const commands = ["grep curl file", "agent-board show", "cd x && FOO=1 curl -s y", "env wget y"];
  for (const command of commands)
    assert.equal(taints(bash(command)), taintingCalls(bash(command)).length > 0, command);
  // A mangled URL leaves no host rather than a raw argument.
  assert.deepEqual(taintingCalls(bash("wget 'http://[bad'"), AT)[0]?.targets, []);
  // Calls inside text the shell runs are recorded; a command casm cannot read says so.
  assert.deepEqual(
    taintingCalls(bash("bash -c 'curl https://x.example/a?k=SECRET'"), AT)[0]?.targets,
    ["x.example"],
  );
  assert.deepEqual(taintingCalls(bash("echo 'curl https://x.example/SECRET"), AT)[0]?.calls, [
    "curl（書き方を読み取れないため、名前が出てくることで数えた）",
  ]);
});

test("results join their call: claude is_error, codex status and exit code, codex started+completed once", () => {
  const bases: TaintBasis[] & { more?: number } = [];
  const use = (id: string, command: string) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
  });
  const result = (id: string, error: boolean) => ({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, is_error: error, content: "x" }] },
  });
  const lines = [
    use("a", "gh auth status"),
    use("b", "curl https://x.example"),
    result("a", true),
    result("b", false),
  ];
  for (const line of lines)
    collectTaint(bases, claude.events(JSON.stringify(line)), AT);
  assert.deepEqual(
    bases.map((b) => [b.calls[0], b.outcome]),
    [
      ["gh auth status", "error"],
      ["curl …", "returned"],
    ],
  );

  const items: TaintBasis[] = [];
  const command = "bash -lc 'gh pr view 3'";
  const item = (type: string, value: object) =>
    JSON.stringify({ type, item: { id: "i1", type: "command_execution", command, ...value } });
  collectTaint(items, codex.events(item("item.started", { status: "in_progress" })), AT);
  assert.equal(items[0]?.outcome, "unknown");
  const completed = item("item.completed", { status: "completed", exit_code: 4 });
  collectTaint(items, codex.events(completed), AT);
  assert.equal(items.length, 1);
  assert.deepEqual([items[0]?.calls, items[0]?.outcome], [["gh pr view …"], "error"]);

  // A long turn keeps a bounded list and counts the rest.
  const many: TaintBasis[] & { more?: number } = [];
  for (let i = 0; i < 25; i++) collectTaint(many, bash("curl x", "c" + i), AT);
  assert.deepEqual([many.length, many.more], [20, 5]);
  const ledger = ledgerBasis({ calls: many, more: many.more ?? 0 });
  assert.deepEqual([ledger.calls.length, ledger.more], [5, 20]);
  assert.ok(!JSON.stringify(ledger).includes('"id"'));
});

const view = (events: Partial<Event>[]): ThreadView => {
  const provenance = events.map(
    (e, i) => ({ v: 1, seq: i + 1, at: AT, origin: "hub", kind: "turn.finished", ...e }) as Event,
  );
  return {
    directTainted: true,
    directTaints: directTaints(provenance),
    deliveryHold: null,
    cards: [],
    undelivered: [],
    rejected: 0,
  } as unknown as ThreadView;
};

test("the mark says what was seen, what follows, and what to check; old records say unknown", () => {
  const basis = ledgerBasis({
    calls: [
      {
        at: AT,
        tool: "Bash",
        calls: ["gh auth status", "gh run list …"],
        targets: ["GitHub（gh）"],
        outcome: "error",
      },
    ],
    more: 0,
  });
  const reason = automaticBlock(
    view([{ casmId: "c1", turn: 2, tainted: true, taintSource: "direct", taintBasis: basis }]),
  )!;
  assert.match(reason, /^スレッドが直接外部を参照しました。/);
  assert.match(reason, /自動では納品しません/);
  assert.match(reason, /承認した後に走ります/);
  assert.match(reason, /確かめること: /);
  assert.match(
    reason,
    /見たもの: \d\d\/\d\d \d\d:\d\d:\d\d Bash「gh auth status」「gh run list …」（参照先 GitHub（gh）、エラーで終わった（出力がなかったとは限らない））$/,
  );
  // The effect comes before the list, so a clipped summary keeps it.
  assert.ok(reason.indexOf("確かめること") < reason.indexOf("見たもの"));

  // A ledger from before the basis was kept: the mark stays, the reason is unknown.
  const unknown = { casmId: "c1", turn: 1, tainted: true, taintSource: "direct" } as const;
  const old = automaticBlock(view([unknown]))!;
  assert.match(old, /見たもの: 不明（.*旧い記録です）/);
  // A live line marked direct and its turn's end count as one turn, with the end's basis.
  const mark = { v: 1, at: AT, casmId: "c1", tainted: true } as const;
  const joined = directTaints([
    { ...mark, seq: 1, origin: "agent", kind: "post", turn: 3, taintSource: "direct" },
    { ...mark, seq: 2, origin: "hub", kind: "turn.finished", turn: 3, taintSource: "direct", taintBasis: basis },
    { ...mark, seq: 3, origin: "agent", kind: "post", turn: 4, taintSource: "inherited" },
  ]);
  assert.equal(joined.length, 1);
  assert.deepEqual(joined[0]?.basis, basis);
  // A turn still running has its mark on live lines; its reason comes when the turn ends.
  const running = directTaints([{ ...mark, seq: 1, origin: "agent", kind: "post", turn: 5, taintSource: "direct" }]);
  assert.match(seenLines(running)[0]!, /まだ記録がありません/);
  const grok = seenLines([{ turn: 1, at: AT, basis: { always: "grok", calls: [], more: 0 } }]);
  assert.match(grok[0]!, /grok は道具の呼び出しを報告しない/);
  assert.match(directTaintReason([]), /見たもの: 記録がありません/);
  const four = [1, 2, 3, 4].map((turn) => ({ turn, at: AT, basis: null }));
  assert.match(seenLines(four)[0]!, /4 回あり、直近 3 回/);
  // Hub notices about the host check carry the list only for a thread that read outside itself.
  assert.equal(withSeen("検査を見送ります", { directTainted: false }), "検査を見送ります");
  assert.match(withSeen("検査を見送ります", view([unknown])), /^検査を見送ります\n見たもの: 不明/);
});
