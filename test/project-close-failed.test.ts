import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { eventBody } from "../src/project/body.ts";
import { deliverySummary } from "../src/project/coordinator.ts";
import { ingestTurn } from "../src/project/ingest.ts";
import { read } from "../src/project/protocol.ts";
import { claimDelivery, finishClaim } from "../src/project/queue-control.ts";
import { sharedInput } from "../src/project/shared-read.ts";
import {
  projectPath,
  readConfig,
  append,
  initProject,
  readEvents,
  type NewEvent,
} from "../src/project/store.ts";
import { sweep } from "../src/project/hub.ts";
import { threadView } from "../src/project/thread.ts";
import { coordinatorTimeline, threadTimeline } from "../src/project/web/client/model/timeline.ts";
import { requireRecord, resume } from "../src/run.ts";
import { acquireLock, processStart, saveRecord } from "../src/state.ts";
import { git, parentRecord } from "./helpers.ts";
import { hubOnce, projectBox } from "./project-helpers.ts";

const thread = "t-00000001";
const reason = "別の手段に引き継いだため";
const close = { kind: "thread.close", thread, reason };
const line = (value: object) => "@casm " + JSON.stringify(value);

function fixture(t: TestContext, status: "failed" | "done" = "failed") {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  const add = (e: NewEvent) => append(dir, "demo", { thread, ...e });
  function create(id: string, role: "thread" | "coordinator") {
    const handle = parentRecord(dir, null);
    const record = requireRecord(dir, handle);
    record.project = { name: "demo", thread: id, role };
    record.nativeId = record.casmId;
    record.cwd = box.repo;
    add({ kind: "thread.created", origin: "hub", thread: id, role, handle, casmId: record.casmId });
    saveRecord(dir, record);
    return record;
  }
  const coord = create("coord", "coordinator");
  const worker = create(thread, "thread");
  worker.status = status;
  worker.turns.push({
    status,
    reason: null,
    result: null,
    startedAt: null,
    finishedAt: null,
    promptFirstLine: null,
    promptSha256: null,
  });
  saveRecord(dir, worker);
  add({ kind: "turn.finished", origin: "hub", casmId: worker.casmId, turn: 1, status });
  const events = () => readEvents(dir, "demo");
  function run(...lines: object[]) {
    assert.ok(ingestTurn(dir, coord, lines.map(line).join("\n"), "done", null, false).ok);
    return events().at(-2)!;
  }
  return {
    ...box,
    coord,
    worker,
    add,
    run,
    events,
    view: (id = thread) => threadView(dir, "demo", id),
  };
}

test("only a coordinator can close a failed turn, without a verdict or a later resume", async (t) => {
  const f = fixture(t);
  assert.equal(read(line(close), "thread").events.length, 0);
  for (const bad of [
    { ...close, reason: "  " },
    { ...close, reason: undefined },
    { ...close, thread: undefined },
    { ...close, verdict: "discarded" },
  ])
    assert.equal(read(line(bad), "coordinator").events.length, 0);
  assert.ok(ingestTurn(f.dir, f.worker, line(close), "failed", "failure", false).ok);
  assert.equal(f.events().at(-2)?.kind, "protocol.rejected");
  const event = f.run(close);
  assert.equal(event.kind, "thread.closed");
  assert.equal(event.from, "coord");
  assert.equal(event.origin, "agent");
  assert.equal(event.reason, reason);
  assert.ok(!("verdict" in event || "assurance" in event));
  assert.equal(f.view().state, "done");
  assert.match(
    JSON.stringify(threadTimeline({ view: f.view(), events: [event] }).items),
    /調整役.*別の手段/,
  );
  assert.equal(f.run(close).kind, "protocol.rejected");
  await assert.rejects(resume(f.worker.aliases[0]!, "x", 1, f.env, f.dir), /closed by coordinator/);
});

test("a failed launch stays failed for waiting dependents", async (t) => {
  const f = fixture(t);
  const source = "t-00000002",
    child = "t-00000003";
  f.add({ kind: "thread.created", origin: "hub", thread: source, casmId: randomUUID() });
  f.add({
    kind: "thread.created",
    origin: "hub",
    thread: child,
    casmId: randomUUID(),
    after: [source],
  });
  f.add({ kind: "thread.failed", origin: "hub", thread: source, reason: "launch failed" });
  assert.equal(f.run({ ...close, thread: source }).kind, "thread.closed");
  f.coord.status = "running";
  f.coord.pid = process.pid;
  f.coord.processStart = processStart(process.pid);
  saveRecord(f.dir, f.coord);
  await sweep(f.dir, f.env, "demo", hubOnce);
  assert.ok(
    !f.events().some((e) => e.kind === "report" && e.about === source && e.state === "done"),
  );
  assert.ok(!f.events().some((e) => e.kind === "thread.started" && e.thread === child));
  assert.match(f.view(child).reason!, /dependency failed/);
  assert.equal(
    f.run({
      kind: "thread.new",
      work: "impl",
      routeReason: "テスト",
      agent: "claude",
      title: "次",
      brief: "x",
      after: [source],
    }).kind,
    "protocol.rejected",
  );
});

test("reject other projects, non-failed states and return the rejection to the coordinator", (t) => {
  const f = fixture(t, "done");
  const other = "t-00000009";
  initProject(f.dir, { name: "other", repo: f.repo });
  append(f.dir, "other", { kind: "thread.created", thread: other, origin: "hub" });
  append(f.dir, "other", { kind: "thread.failed", thread: other, origin: "hub" });
  assert.match(String(f.run({ ...close, thread: other }).reason), /プロジェクト/);
  for (const state of ["idle", "blocked", "review_ready", "paused"]) {
    f.add({ kind: "state", origin: "agent", turn: 1, casmId: f.worker.casmId, state });
    const e = f.run(close);
    assert.equal(e.kind, "protocol.rejected");
    assert.equal(f.view("coord").undelivered.at(-1)?.seq, e.seq);
    assert.match(eventBody(e, new Map(), new Map()).text, new RegExp(state));
  }
  f.worker.status = "running";
  f.worker.pid = process.pid;
  f.worker.processStart = processStart(process.pid);
  saveRecord(f.dir, f.worker);
  assert.equal(f.view().state, "working");
  assert.match(String(f.run(close).reason), /working/);
  assert.equal(readEvents(f.dir, "other").length, 2);
});

test("a queued retry, reserved delivery or session lock wins over closure", (t) => {
  const f = fixture(t);
  const release = acquireLock(f.dir, f.worker.aliases[0]!);
  try {
    assert.match(String(f.run(close).reason), /再開/);
  } finally {
    release();
  }
  const expected = f.view();
  const claim = claimDelivery(f.dir, "demo", expected, [], {
    casmId: f.worker.casmId,
    turn: 2,
    prompt: "retry",
  })!;
  assert.match(String(f.run(close).reason), /配達/);
  f.add(finishClaim(claim, false));
  assert.match(
    String(f.run({ kind: "thread.send", thread, text: "続き" }, close).reason),
    /未配達/,
  );
  assert.equal(f.view().undelivered.length, 1);
  assert.equal(f.run(close).kind, "protocol.rejected");
});

test("closing first invalidates a stale reservation and a send in the same batch", (t) => {
  const f = fixture(t);
  const expected = f.view();
  assert.equal(
    f.run(close, { kind: "thread.send", thread, text: "続き" }).kind,
    "protocol.rejected",
  );
  assert.equal(f.view().state, "done");
  assert.equal(
    claimDelivery(f.dir, "demo", expected, [], {
      casmId: f.worker.casmId,
      turn: 2,
      prompt: "retry",
    }),
    undefined,
  );
  assert.ok(!f.events().some((e) => e.kind === "message"));
});

test("an explicitly failed state closes after the turn finishes", (t) => {
  const f = fixture(t, "done");
  f.add({ kind: "state", origin: "agent", turn: 1, casmId: f.worker.casmId, state: "failed" });
  assert.equal(f.run(close).kind, "thread.closed");
});

test("open cards survive a refused close", (t) => {
  const f = fixture(t);
  f.add({ kind: "ask", origin: "agent", question: "問い", options: [] });
  assert.match(String(f.run(close).reason), /未回答/);
  assert.equal(f.view().cards[0]?.answered, null);
});

for (const committed of [false, true])
  test("preserve and report " + (committed ? "branch commits" : "uncommitted files"), (t) => {
    const f = fixture(t);
    const base = git(f.repo, "rev-parse", "HEAD");
    const path = join(f.root, "tree"),
      branch = "work";
    git(f.repo, "worktree", "add", "-b", branch, path);
    writeFileSync(join(path, "result"), "keep");
    if (committed) {
      git(path, "add", "result");
      git(path, "commit", "-m", "result");
    }
    f.worker.mode = "worktree";
    f.worker.cwd = path;
    f.worker.worktree = {
      repo: f.repo,
      path,
      branch,
      base,
      head: git(path, "rev-parse", "HEAD"),
      commits: Number(committed),
      removed: false,
      error: null,
    };
    saveRecord(f.dir, f.worker);
    const e = f.run(close);
    assert.equal(e.kind, "thread.closed");
    assert.equal(f.view().delivery?.stage, "retained");
    assert.match(deliverySummary(f.dir, "demo"), /未納品.*変更.*work/);
    assert.equal(f.view("coord").undelivered.at(-1)?.seq, e.seq);
    assert.match(eventBody(e, new Map(), new Map()).text, /変更.*work/);
    assert.equal(readFileSync(join(path, "result"), "utf8"), "keep");
    assert.equal(git(f.repo, "rev-parse", branch), f.worker.worktree.head);
  });

test("in-place changes stay visible after closure", (t) => {
  const f = fixture(t);
  f.worker.mode = "in-place";
  saveRecord(f.dir, f.worker);
  writeFileSync(join(f.repo, "result"), "pending");
  assert.match(String(f.run(close).retained), /未コミット/);
  assert.equal(f.view().delivery?.stage, "retained");
});

test("an active delivery approval prevents closing", (t) => {
  const f = fixture(t);
  f.add({ kind: "delivery.approved", origin: "human" });
  assert.match(String(f.run(close).reason), /納品中/);
  assert.equal(f.view().state, "failed");
});

test("the coordinator can move its pending input before closing a failed worker", (t) => {
  const f = fixture(t);
  const message = f.add({
    kind: "message",
    origin: "agent",
    from: "coord",
    text: "別の方法で続けてください",
  });
  const refusal = f.run(close);
  assert.equal(refusal.kind, "protocol.rejected");
  const notice = eventBody(refusal, new Map(), new Map()).text;
  assert.match(notice, /message\.reroute.*waitDelivery.*false/);
  assert.ok(notice.includes(JSON.stringify([message.seq])));
  const move = { kind: "message.reroute", thread, seqs: [message.seq] };
  assert.equal(f.run({ ...move, waitDelivery: true }).kind, "protocol.rejected");
  assert.equal(f.view().undelivered.length, 1);
  assert.equal(f.run({ ...move, waitDelivery: false }).kind, "message.rerouted");
  assert.equal(f.view().undelivered.length, 0);
  assert.equal(f.run(close).kind, "thread.closed");
});

test("moving then closing in one batch does not wait on the failed source", (t) => {
  const f = fixture(t);
  const msg = f.add({ kind: "message", origin: "agent", from: "coord", text: "引き継ぎ" });
  const end = f.run({ kind: "message.reroute", thread, seqs: [msg.seq] }, close);
  assert.equal(end.kind, "thread.closed");
  const move = f.events().find((e) => e.kind === "message.rerouted")!;
  assert.equal(move.waitDelivery, false);
  assert.deepEqual(move.after, []);
  assert.match(String(move.brief), /引き継ぎ/);
  assert.equal(end.thread, thread);
  assert.equal(f.view().state, "done");
});

test("the coordinator cannot move another sender's input out of a failed worker", (t) => {
  const f = fixture(t);
  const msg = f.add({ kind: "message", origin: "human", text: "再試行" });
  f.run({ kind: "message.reroute", thread, seqs: [msg.seq], waitDelivery: false }, close);
  assert.equal(f.view().state, "failed");
  assert.equal(f.view().undelivered[0]?.seq, msg.seq);
  assert.equal(f.events().filter((e) => e.kind === "protocol.rejected").length, 2);
  assert.ok(!f.events().some((e) => e.kind === "message.rerouted"));
});

test("a refused close can be retried after moving the input in the same turn", (t) => {
  const f = fixture(t);
  const msg = f.add({ kind: "message", origin: "agent", from: "coord", text: "続き" });
  const end = f.run(
    close,
    { kind: "message.reroute", thread, seqs: [msg.seq], waitDelivery: false },
    close,
  );
  assert.equal(end.kind, "thread.closed");
  assert.deepEqual(
    f
      .events()
      .slice(-4)
      .map((e) => e.kind),
    ["protocol.rejected", "message.rerouted", "thread.closed", "turn.finished"],
  );
});

test("a malformed closure returns its reason to the coordinator without affecting the worker", (t) => {
  const f = fixture(t);
  const denied = f.run({ ...close, reason: "" });
  assert.equal(denied.kind, "protocol.rejected");
  assert.match(String(denied.reason), /thread.close: bad reason/);
  assert.equal(f.view("coord").undelivered.at(-1)?.seq, denied.seq);
  assert.equal(f.view().state, "failed");
});

function requestedRead(t: TestContext) {
  const f = fixture(t);
  const home = process.env.HOME;
  process.env.HOME = f.root;
  t.after(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  });
  const root = join(f.root, ".local/state/shared-tmp/demo");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = "notes.md";
  writeFileSync(join(root, path), "harmless");
  writeFileSync(
    join(projectPath(f.dir, "demo"), "project.json"),
    JSON.stringify({ ...readConfig(f.dir, "demo"), sharedReadRoot: "demo" }),
  );
  assert.ok(
    ingestTurn(
      f.dir,
      f.worker,
      line({ kind: "read.request", path, reason }),
      "failed",
      "failure",
      false,
    ).ok,
  );
  const request = f.events().find((e) => e.readAction === "request")!.seq;
  return {
    ...f,
    grant: { kind: "read.grant", thread, path, request, reason },
    input: () => sharedInput(f.dir, "demo", thread),
  };
}
const linux = { skip: process.platform !== "linux" && "Linux only" };
test("coordinator closure expires an existing read grant", linux, (t) => {
  const f = requestedRead(t);
  assert.equal(f.run(f.grant).readAction, "grant");
  assert.match(f.input().join(""), /harmless/);
  assert.equal(f.run(close).kind, "thread.closed");
  assert.equal(f.view().state, "done");
  assert.deepEqual(f.input(), []);
});
test("grant after close in the same reply is rejected", linux, (t) => {
  const f = requestedRead(t);
  const result = f.run(close, f.grant);
  assert.equal(f.events().at(-3)?.kind, "thread.closed");
  assert.equal(result.kind, "protocol.rejected");
  assert.match(String(result.reason), /終了済み/);
  assert.deepEqual(f.input(), []);
});
test("close after grant in the same reply expires the grant", linux, (t) => {
  const f = requestedRead(t);
  assert.equal(f.run(f.grant, close).kind, "thread.closed");
  assert.equal(f.events().at(-3)?.readAction, "grant");
  assert.equal(f.view().state, "done");
  assert.deepEqual(f.input(), []);
});
test("a grant notice cannot mask other pending input", linux, (t) => {
  const f = requestedRead(t);
  f.add({ kind: "message", origin: "agent", from: "coord", text: "未配達" });
  assert.match(String(f.run(f.grant, close).reason), /未配達/);
  assert.equal(f.view().state, "failed");
});

for (const [name, input] of [
  ["failed recipient", line({ kind: "thread.send", thread, text: "追加" })],
  ["invalid JSON", '@casm {"kind":"thread.new",'],
  ["misplaced prefix", '- @casm {"kind":"thread.new","agent":"codex"}'],
  [
    "invalid request",
    line({
      kind: "thread.new",
      work: "impl",
      agent: "codex",
      brief: "作業",
      title: "長".repeat(81),
    }),
  ],
] as const)
  test("dispatch feedback: " + name, (t) => {
    const f = fixture(t, "done");
    f.add({ kind: "state", origin: "agent", state: "failed", casmId: f.worker.casmId, turn: 1 });
    const reply = line({ kind: "reply", text: "依頼しました" });
    assert.ok(ingestTurn(f.dir, f.coord, reply + "\n" + input, "done", null, false).ok);
    const view = f.view("coord");
    const denied = view.undelivered.at(-1);
    assert.equal(denied?.kind, "protocol.rejected");
    assert.match(eventBody(denied!, new Map(), new Map()).text, /受理されませんでした/);
    assert.match(
      JSON.stringify(coordinatorTimeline({ threads: [view] }, { view, events: f.events() }).items),
      /受理されませんでした/,
    );
    assert.equal(
      f.events().some((e) => e.kind === "thread.requested" || e.kind === "message"),
      false,
    );
  });

test("dispatch feedback: accepted requests do not warn", (t) => {
  const f = fixture(t, "done");
  f.run(
    {
      kind: "thread.new",
      work: "impl",
      routeReason: "テスト",
      agent: "codex",
      title: "確認",
      brief: "作業",
    },
    { kind: "thread.send", thread, text: "追加" },
  );
  assert.equal(
    f.events().some((e) => e.kind === "protocol.rejected"),
    false,
  );
  assert.equal(f.view("coord").undelivered.length, 0);
});

test("dispatch feedback: a partial failure is delivered once without replaying older rejections", (t) => {
  const f = fixture(t, "done");
  f.add({ kind: "protocol.rejected", thread: "coord", origin: "agent", reason: "not JSON" });
  const denied = f.run(
    {
      kind: "thread.new",
      work: "impl",
      routeReason: "テスト",
      agent: "codex",
      title: "調査",
      brief: "確認",
    },
    { kind: "thread.send", thread: "t-99999999", text: "追加" },
  );
  const coord = f.view("coord");
  assert.deepEqual(
    coord.undelivered.map((e) => e.seq),
    [denied.seq],
  );
  assert.match(eventBody(denied, new Map(), new Map()).text, /t-99999999/);
  const claim = claimDelivery(f.dir, "demo", coord, coord.undelivered, {
    casmId: f.coord.casmId,
    turn: 2,
    prompt: "feedback",
  });
  assert.ok(claim);
  f.add(finishClaim(claim, true));
  assert.equal(f.view("coord").undelivered.length, 0);
  assert.equal(f.events().filter((e) => e.kind === "thread.requested").length, 1);
});
