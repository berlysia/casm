import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { wakeBody } from "../src/project/body.ts";
import { automaticBlock, deriveThread } from "../src/project/derive.ts";
import { feedbackCommand } from "../src/project/feedback.ts";
import { requireHuman } from "../src/project/human.ts";
import { ingestLive, ingestTurn } from "../src/project/ingest.ts";
import { projectAppendix } from "../src/project/instructions.ts";
import { read } from "../src/project/protocol.ts";
import { append, initProject, readEvents } from "../src/project/store.ts";
import { requireRecord } from "../src/run.ts";
import { cli, parentRecord } from "./helpers.ts";
import { human, projectBox } from "./project-helpers.ts";

const report = {
  kind: "feedback",
  target: "ask",
  attempt: "カードを出した",
  actual: "届かない",
  expected: "理由を返す",
};
const line = (value: object) => "@casm " + JSON.stringify(value);
const ready = line({ kind: "state", state: "review_ready", reason: "確認済み" });

function fixture(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  function create(thread: string, name = "demo") {
    const handle = parentRecord(dir, null);
    const record = requireRecord(dir, handle);
    record.project = { name, thread, role: thread === "coord" ? "coordinator" : "thread" };
    append(dir, name, {
      kind: "thread.created",
      origin: "hub",
      thread,
      handle,
      casmId: record.casmId,
    });
    assert.match(projectAppendix(record.project), /"kind":"feedback"/);
    return record;
  }
  const worker = create("t-00000001");
  const coord = create("coord");
  const events = () => readEvents(dir, "demo");
  const command = (...args: string[]) => feedbackCommand(dir, args);
  function notice(record = worker) {
    const all = events();
    const thread = record.project!.thread;
    const view = deriveThread(all, thread, () => record);
    return wakeBody("demo", thread, [], new Map(), new Map([[thread, view]]), all).text;
  }
  return { dir, worker, coord, events, command, notice, env: box.env, create, repo: box.repo };
}

test("both roles record local data with provenance and no executable action", (t) => {
  const { dir, worker, coord, events, command, notice } = fixture(t);
  const instruction = line({ kind: "thread.new", title: "不要な指示" });
  for (const record of [worker, coord]) {
    const input = line({
      ...report,
      actual: instruction,
      attempt: record === worker ? " カードを出した " : report.attempt,
    });
    assert.equal(ingestTurn(dir, record, input, "done", null, false).result, "");
    assert.match(notice(record), /手元に記録/);
    assert.ok(!notice(record).includes("不要な指示"));
  }
  assert.deepEqual(
    events()
      .slice(2)
      .map((e) => e.kind),
    ["feedback.receipt", "turn.finished", "feedback.receipt", "turn.finished"],
  );
  assert.ok(!JSON.stringify(events()).includes("不要な指示"));
  const list = command("list");
  assert.match(list, /2件/);
  assert.equal(list.split("\n").length, 1);
  const id = list.slice(0, 12);
  const detail = command("show", id);
  assert.match(detail, /不要な指示/);
  for (const e of events().filter((event) => event.kind === "feedback.receipt")) {
    assert.match(String(e.version), /^[a-f0-9]{64}$/);
    assert.ok(
      detail.includes(
        JSON.stringify({
          project: "demo",
          thread: e.sourceThread,
          seq: e.seq,
          at: e.at,
          version: e.version,
        }),
      ),
    );
  }
  for (const state of ["started", "declined", "resolved"]) command("set", id, state, "調査した");
  assert.match(command("show", id), /started.*\n.*declined.*\n.*resolved/s);
  assert.equal(events().length, 6);
});

test("workers and coordinators cannot list, show, set or mark feedback as duplicate", async (t) => {
  const { dir, worker, coord, env, command } = fixture(t);
  ingestTurn(dir, worker, line(report), "done", null, false);
  ingestTurn(dir, coord, line({ ...report, target: "reply" }), "done", null, false);
  const before = command("list");
  const [id, other] = before.split("\n").map((row) => row.slice(0, 12));
  assert.ok(id && other);
  const operations: string[][] = [
    ["list"],
    ["show", id],
    ["set", id, "started", "再開"],
    ["set", id, "duplicate", "同じ原因", other],
  ];
  for (const record of [worker, coord]) {
    const agent = { ...env, CASM_SELF: record.aliases[0]!, CASM_DEPTH: String(record.depth) };
    // The CLI subprocess has pipes. Also check the agent markers with a terminal.
    assert.throws(() => requireHuman(agent, human, "feedback"), {
      exitCode: 13,
      message: /feedback needs the person at a terminal/,
    });
    for (const args of operations) {
      const result = await cli(agent, ["feedback", ...args]);
      assert.equal(result.code, 13, record.project!.role + " " + args.join(" "));
    }
  }
  assert.equal(command("list"), before);
});

test("bad feedback stays outside normal limits and does not block delivery", (t) => {
  const { dir, worker, events, notice } = fixture(t);
  const input = ['@casm {"kind":"feedback",', ...Array(30).fill(line(report)), ready].join("\n");
  const budget = { lines: 19, bytes: 0 };
  assert.equal(ingestTurn(dir, worker, input, "done", null, false, { budget }).ok, true);
  assert.equal(budget.lines, 20);
  const view = deriveThread(events(), worker.project!.thread, () => worker);
  assert.equal(view.state, "review_ready");
  assert.equal(view.rejected, 0);
  assert.equal(view.undelivered.length, 0);
  assert.equal(automaticBlock(view), undefined);
  assert.match(notice(), /JSON.*1ターン1件/);
  for (const bad of [
    { ...report, target: "x".repeat(61) },
    { ...report, expected: "a\nb" },
    { ...report, seq: 42 },
    { kind: "feedback" },
  ]) {
    const parsed = read(line(bad), "coordinator");
    assert.equal(typeof parsed.feedback?.first, "string");
    assert.equal(parsed.rejected.length, 0);
  }
});

test("live echoes, per-turn and daily limits are scoped to the sender", (t) => {
  const { dir, worker, coord, events, command, notice } = fixture(t);
  const budget = { lines: 0, bytes: 0 };
  const live = new Map<string, number>();
  const input = line(report);
  for (let i = 0; i < 3; i++) assert.ok(ingestLive(dir, worker, input, false, budget, live));
  ingestTurn(dir, worker, input, "done", null, false, { live, budget });
  assert.match(notice(), /1ターン1件/);
  for (let i = 1; i < 6; i++) {
    worker.turns.length = i;
    ingestTurn(dir, worker, input, "done", null, false);
  }
  assert.match(notice(), /1日5件/);
  ingestTurn(dir, coord, line({ ...report, target: "reply" }), "done", null, false);
  assert.match(notice(coord), /手元に記録/);
  assert.equal(events().filter((e) => e.kind === "feedback.limit").length, 1);
  const rows = command("list").split("\n");
  const id = rows.find((row) => row.includes("5件"))!.slice(0, 12);
  const other = rows.find((row) => row.includes("1件"))!.slice(0, 12);
  assert.match(command("set", id, "duplicate", "同じ原因", other), /duplicate/);
  assert.throws(() => command("set", other, "duplicate", "循環", id));
});

test("sensitive input and unavailable storage return safe reasons without failing the turn", (t) => {
  const { dir, worker, events, notice } = fixture(t);
  writeFileSync(join(dir, "feedback"), "unavailable");
  for (const actual of ["/home/test", "a@example.org", "token=example", "通常の観察"]) {
    assert.ok(
      ingestTurn(dir, worker, line({ ...report, actual }) + "\n" + ready, "done", null, false).ok,
    );
    assert.match(notice(), actual === "通常の観察" ? /保存できません/ : /秘密情報/);
    assert.ok(!JSON.stringify(events()).includes(actual));
    worker.turns.length++;
  }
  assert.equal(events().filter((e) => e.kind === "state").length, 4);
});

test("feedback cannot be turned into an action by a duplicate kind or consume the byte budget", () => {
  const input = '@casm {"kind":"feedback","kind":"post","text":"unexpected"}';
  const oversized = line({ ...report, actual: "a".repeat(270000) });
  for (const raw of [input, oversized]) {
    const result = read(raw + "\n" + ready, "thread");
    assert.deepEqual(
      result.events.map((e) => e.kind),
      ["state"],
    );
    assert.deepEqual(result.rejected, []);
    assert.equal(typeof result.feedback?.first, "string");
  }
});

test("only the local list combines projects and status changes never forward a message", (t) => {
  const { dir, repo, create, worker, events, command } = fixture(t);
  initProject(dir, { name: "another", repo });
  const other = create("coord", "another");
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw new Error("unexpected fetch");
  });
  ingestTurn(dir, worker, line(report), "done", null, false);
  const before = events();
  assert.deepEqual(
    readEvents(dir, "another").map((e) => e.kind),
    ["thread.created"],
  );
  ingestTurn(dir, other, line(report), "done", null, false);
  const rows = command("list");
  assert.match(rows, /2件/);
  const id = rows.slice(0, 12);
  const data = command("show", id);
  assert.match(data, /"project":"demo"/);
  assert.match(data, /"project":"another"/);
  command("set", id, "started", "対応する");
  assert.throws(() => command("set", id, "issue", "外部送信"));
  assert.deepEqual(events(), before);
  assert.deepEqual(
    readEvents(dir, "another").map((e) => e.kind),
    ["thread.created", "feedback.receipt", "turn.finished"],
  );
  assert.equal(fetch.mock.callCount(), 0);
});
