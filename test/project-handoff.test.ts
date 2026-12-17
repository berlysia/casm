import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { eventBody } from "../src/project/body.ts";
import { deliverySummary } from "../src/project/coordinator.ts";
import { dependencyView, deriveThread } from "../src/project/derive.ts";
import { handoffProblem, handoffs, linkProblem, neverLaunched } from "../src/project/handoff.ts";
import { sweep } from "../src/project/hub.ts";
import { ingestTurn } from "../src/project/ingest.ts";
import { check } from "../src/project/protocol.ts";
import { threadListText } from "../src/project/render.ts";
import { append, readEvents, type Event } from "../src/project/store.ts";
import { threadDisplay } from "../src/project/thread-state.ts";
import { threadTimeline } from "../src/project/web/client/model/timeline.ts";
import { requireRecord } from "../src/run.ts";
import { acquireLock, processStart, saveRecord, type SessionRecord } from "../src/state.ts";
import { createWorktree } from "../src/worktree.ts";
import { git, parentRecord, repo, sandbox } from "./helpers.ts";
import { hubOnce, projectBox } from "./project-helpers.ts";

const thread = "t-00983d40";
const to = "t-fade1e85";
const link = { kind: "thread.handoff", thread, to };
const close = { kind: "thread.close", thread, handedTo: to, reason: "比較レビューを受領" };
function fixture(request = false) {
  const events: Event[] = [];
  function add(kind: string, fields: Partial<Event> = {}) {
    const e: Event = {
      ...(kind === "ask" && {
        question: "確認",
        options: [
          { label: "はい", consequence: "進む" },
          { label: "いいえ", consequence: "止める" },
        ],
      }),
      v: 1,
      seq: events.length + 1,
      at: new Date().toISOString(),
      kind,
      origin: "agent" as const,
      thread,
      ...fields,
    };
    events.push(e);
    return e;
  }
  const records = new Map<string, SessionRecord>();
  function create(id: string, requestSeq?: number) {
    const record = {
      casmId: id,
      aliases: [id],
      status: "done",
      turns: [{ status: "done" }],
      project: { name: "demo", role: "thread", thread: id },
      mode: "read-only",
      write: false,
      worktree: null,
      cloud: null,
    } as SessionRecord;
    records.set(id, record);
    const common = { thread: id, casmId: id };
    const created = add("thread.created", {
      ...common,
      origin: "hub",
      role: "thread",
      mode: record.mode,
      handle: id,
      title: "設計案の比較レビュー",
      requestSeq,
    });
    const state = add("state", {
      ...common,
      turn: 1,
      state: id === thread ? "blocked" : "review_ready",
      waitFor: id === thread ? "coordinator" : undefined,
    });
    add("turn.finished", { ...common, turn: 1, status: "done", origin: "hub" });
    return { record, created, state };
  }
  const source = create(thread);
  const pending = request
    ? add("thread.requested", { thread: "coord", handoffFrom: thread })
    : undefined;
  const target = create(to);
  const closed = add("thread.closed", { origin: "hub", thread: to, auto: true });
  const lookup = (id: string) => records.get(id) ?? null;
  return {
    events,
    add,
    source,
    target,
    pending,
    closed,
    lookup,
    records,
    register: () => add(link.kind, { ...link, from: "coord" }),
    problem: () => handoffProblem(events, "demo", thread, to, lookup),
  };
}

test("manual: an existing comparison review needs explicit pairing, then closes without a success verdict", () => {
  const f = fixture();
  assert.match(f.problem()!, /対応/);
  assert.equal(linkProblem(f.events, thread, to), undefined);
  assert.ok(linkProblem(f.events, thread, thread));
  assert.ok(linkProblem(f.events, thread, "t-00000000"));
  f.register();
  assert.equal(f.problem(), undefined);
  const event = f.add("thread.closed", { from: "coord", handedTo: to, reason: close.reason });
  const view = deriveThread(f.events, thread, f.lookup);
  assert.equal(view.state, "done");
  assert.equal(view.closedFailed, undefined);
  assert.equal(view.delivery, undefined);
  assert.equal(dependencyView(view).state, "failed");
  assert.equal(threadDisplay(view).label, "引き継ぎ済み");
  for (const text of [
    threadListText([view]),
    eventBody(event, new Map(), new Map()).text,
    JSON.stringify(threadTimeline({ view, events: [event] }).items),
  ]) {
    assert.match(text, /引き継ぎ済み/);
    assert.match(text, /t-fade1e85/);
    assert.doesNotMatch(text, /失敗後/);
  }
  assert.ok(f.problem());
});

test("a successor that started after a dependency still lets the source close", () => {
  const f = fixture();
  f.register();
  // The hub writes this when a thread waiting on `after` starts (thread.ts).
  f.add("thread.handed", { origin: "hub", thread: to, after: ["t-00000001"], upTo: 1 });
  assert.equal(f.problem(), undefined);
  // Kinds this version does not know still keep the source open, and the refusal names them.
  f.add("thread.unheard", { origin: "hub", thread: to });
  assert.match(f.problem()!, /未対応のイベントログの記録があります.*thread\.unheard/);
  assert.doesNotMatch(f.problem()!, /thread\.handed/);
});

test("a branch successor needs an adopted result with delivery completed", () => {
  const f = fixture();
  f.register();
  f.target.created.mode = f.target.record.mode = "worktree";
  f.closed.verdict = "adopted";
  assert.ok(f.problem());
  f.closed.merged = { branch: "casm/target", commit: "a".repeat(40) };
  f.target.record.worktree = {
    branch: "casm/target",
    repo: "/repo",
    path: "/work",
    base: "b".repeat(40),
    head: "c".repeat(40),
    commits: 1,
    removed: true,
    error: null,
  };
  assert.ok(f.problem());
  f.closed.cleaned = f.closed.pushed = true;
  assert.equal(f.problem(), undefined);
  f.target.record.worktree = null;
  assert.ok(f.problem());
});

test("coordinator protocol binds a new request by requestSeq only", () => {
  const request = {
    kind: "thread.new",
    work: "impl",
    routeReason: "テスト",
    agent: "codex",
    title: "比較",
    brief: "比較",
    handoffFrom: thread,
  };
  for (const proto of [request, link, close]) {
    assert.deepEqual(check(proto, "coordinator"), proto);
    assert.equal(typeof check(proto, "thread"), "string");
  }
  assert.equal(typeof check({ ...close, reason: " " }, "coordinator"), "string");
  const f = fixture(true);
  const pending = f.pending!;
  assert.equal(handoffs(f.events).get(thread)?.to, null);
  assert.ok(f.problem());
  f.target.created.requestSeq = pending.seq;
  assert.equal(f.problem(), undefined);
  pending.kind = "message.rerouted";
  assert.ok(f.problem());
});

for (const [name, change] of Object.entries<(f: ReturnType<typeof fixture>) => void>({
  "open card": (f) => f.add("ask", { irreversible: true }),
  "proceeding card": (f) => f.add("ask", { irreversible: false, recommended: 0 }),
  "queued message": (f) => f.add("message", { from: "coord" }),
  "queued answer": (f) => {
    const ask = f.add("ask");
    f.add("card.answered", { card: "c-" + ask.seq, option: 1, origin: "human" });
  },
  "target pending input hidden by closure": (f) => f.add("message", { thread: to }),
  "verification in progress": (f) => f.add("verify.started", { thread: "coord", about: thread }),
  "unverified writable mode": (f) => (f.source.record.write = true),
  "delivery claim": (f) => f.add("queue.claimed", { seqs: [] }),
  person: (f) => (f.source.state.waitFor = "human"),
  "unknown wait": (f) => (f.source.state.waitFor = undefined),
  running: (f) => (f.source.record.status = "running"),
  "running target": (f) => (f.target.record.status = "running"),
  "missing session": (f) => f.records.delete(thread),
  "missing target": (f) => f.records.delete(to),
  "unknown version": (f) => f.add("message", { v: 999 }),
  hold: (f) => f.add("delivery.hold", { hold: true }),
  approval: (f) => f.add("delivery.approved"),
  "waiting dependent": (f) => f.add("thread.created", { thread: "t-00000001", after: [thread] }),
  "queued dependent": (f) => f.add("thread.requested", { thread: "coord", after: [thread] }),
  unfinished: (f) => (f.closed.kind = "post"),
  failed: (f) => (f.target.state.state = "failed"),
  "closed after failure": (f) => (f.closed.from = "coord"),
  discarded: (f) => (f.closed.verdict = "discarded"),
  redone: (f) => (f.closed.verdict = "redone"),
  reassigned: (f) => f.add("thread.handoff", { from: "coord", to: "t-00000001" }),
  resumed: (f) => {
    f.source.record.turns.push(f.source.record.turns[0]!);
    f.add("state", { casmId: thread, turn: 2, state: "blocked", waitFor: "coordinator" });
    f.add("turn.finished", { casmId: thread, turn: 2, status: "done" });
  },
}))
  test("keep original: " + name, () => {
    const f = fixture();
    f.register();
    change(f);
    assert.ok(f.problem());
  });

test("only a clean worktree still on its recorded branch and base qualifies", (t) => {
  const b = sandbox();
  t.after(b.cleanup);
  const f = fixture();
  f.register();
  const record = f.source.record;
  record.mode = "worktree";
  record.write = true;
  f.source.created.mode = "worktree";
  assert.ok(f.problem());
  const tree = createWorktree(b.dir, repo(b.root), "12345678", b.env);
  record.worktree = tree;
  record.cwd = tree.path;
  assert.equal(f.problem(), undefined);
  tree.error = "snapshot";
  assert.ok(f.problem());
  tree.error = null;
  writeFileSync(join(tree.path, "new"), "change");
  assert.match(f.problem()!, /変更/);
  git(tree.path, "add", "new");
  assert.ok(f.problem());
  git(tree.path, "commit", "-m", "change");
  assert.ok(f.problem());
  tree.commits = 1;
  tree.head = git(tree.path, "rev-parse", "HEAD");
  assert.ok(f.problem());
  assert.equal(git(tree.repo, "rev-parse", tree.branch), tree.head);
});

// The source failed to launch: no record, no turn. The successor's branch was adopted.
function unlaunchedFixture() {
  const f = fixture();
  f.register();
  f.events.splice(f.events.indexOf(f.source.state), 2);
  f.records.delete(thread);
  f.source.created.mode = "worktree";
  f.add("thread.failed", { origin: "hub", reason: "no record" });
  f.target.created.mode = f.target.record.mode = "worktree";
  f.target.record.worktree = {
    branch: "casm/target",
    repo: "/repo",
    path: "/work",
    base: "b".repeat(40),
    head: "c".repeat(40),
    commits: 1,
    removed: true,
    error: null,
  };
  Object.assign(f.closed, {
    verdict: "adopted",
    merged: { branch: "casm/target", commit: "a".repeat(40) },
    cleaned: true,
    pushed: true,
  });
  let launched = false;
  return {
    ...f,
    launch: () => (launched = true),
    problem: () => handoffProblem(f.events, "demo", thread, to, f.lookup, undefined, () => !launched),
  };
}

test("a source that never launched closes behind an adopted successor", () => {
  const f = unlaunchedFixture();
  assert.equal(f.problem(), undefined);
  // The default probe confirms nothing, so the session check still refuses.
  assert.match(handoffProblem(f.events, "demo", thread, to, f.lookup)!, /セッションを確認できません/);
});

for (const [name, change] of Object.entries<(f: ReturnType<typeof unlaunchedFixture>) => void>({
  "successor not yet closed": (f) => (f.closed.kind = "post"),
  "successor not adopted": (f) => delete f.closed.verdict,
  "successor read-only": (f) => {
    f.target.created.mode = f.target.record.mode = "read-only";
    f.target.record.worktree = null;
    delete f.closed.merged;
  },
  "successor discarded": (f) => (f.closed.verdict = "discarded"),
  "successor delivery unfinished": (f) => (f.closed.cleaned = false),
  "session exists": (f) => f.records.set(thread, f.source.record),
  "branch or worktree created": (f) => f.launch(),
  "a turn ran": (f) => f.add("turn.finished", { casmId: thread, turn: 1, status: "failed" }),
  "a worker line exists": (f) => f.add("post", { casmId: thread, turn: 1, text: "途中" }),
  "launch not failed": (f) => (f.events.find((e) => e.kind === "thread.failed")!.kind = "post"),
  "launch deferred": (f) => f.add("thread.deferred", { origin: "hub" }),
  "open card": (f) => f.add("ask", { origin: "hub", irreversible: true }),
  "queued message": (f) => f.add("message", { from: "coord" }),
  "delivery claim": (f) => f.add("queue.claimed", { seqs: [] }),
  "waiting dependent": (f) => f.add("thread.created", { thread: "t-00000001", after: [thread] }),
  "already closed": (f) => f.add("thread.closed", { origin: "human", verdict: "discarded" }),
}))
  test("never launched, keep original: " + name, () => {
    const f = unlaunchedFixture();
    change(f);
    assert.ok(f.problem());
  });

test("never launched means no casm worktree directory and no casm branch", (t) => {
  const b = sandbox();
  t.after(b.cleanup);
  const root = repo(b.root);
  const casmId = "abcdef12-0000-4000-8000-000000000000";
  const session = { casmId, mode: "worktree", cwd: root } as unknown as Event;
  assert.equal(neverLaunched(b.dir, session, b.env), true);
  assert.equal(neverLaunched(b.dir, { ...session, mode: "read-only" }, b.env), true);
  assert.equal(neverLaunched(b.dir, { ...session, mode: "cloud" }, b.env), false);
  assert.equal(neverLaunched(b.dir, { ...session, cwd: b.root + "/missing" }, b.env), false);
  git(root, "branch", "pedum/abcdef12");
  assert.equal(neverLaunched(b.dir, session, b.env), false);
  git(root, "branch", "-m", "pedum/abcdef12", "casm/abcdef12");
  assert.equal(neverLaunched(b.dir, session, b.env), false);
  git(root, "branch", "-D", "casm/abcdef12");
  assert.equal(neverLaunched(b.dir, session, b.env), true);
  createWorktree(b.dir, root, casmId, b.env);
  git(root, "branch", "-m", "casm/abcdef12", "renamed");
  assert.equal(neverLaunched(b.dir, session, b.env), false);
});

test("the coordinator closes a source that never launched once its successor is merged", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  const repoPath = join(box.root, "repo");
  const coord = requireRecord(dir, parentRecord(dir, null));
  coord.project = { name: "demo", role: "coordinator", thread: "coord" };
  saveRecord(dir, coord);
  append(dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread: "coord",
    casmId: coord.casmId,
    handle: coord.aliases[0],
    role: "coordinator",
    mode: coord.mode,
  });
  const casmId = "c00c49cb-0000-4000-8000-000000000000";
  append(dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    thread,
    casmId,
    handle: "codex:casm-" + casmId,
    role: "thread",
    mode: "worktree",
    cwd: repoPath,
  });
  append(dir, "demo", { kind: "thread.failed", origin: "hub", thread, reason: "no record" });
  const target = requireRecord(dir, parentRecord(dir, null));
  target.project = { name: "demo", role: "thread", thread: to };
  target.mode = "worktree";
  target.write = true;
  target.worktree = {
    branch: "casm/target",
    repo: repoPath,
    path: join(box.root, "work"),
    base: "b".repeat(40),
    head: "c".repeat(40),
    commits: 1,
    removed: true,
    error: null,
  };
  target.turns.push({
    status: "done",
    reason: null,
    result: null,
    startedAt: null,
    finishedAt: null,
    promptFirstLine: null,
    promptSha256: null,
  });
  saveRecord(dir, target);
  const base = { thread: to, casmId: target.casmId };
  append(dir, "demo", {
    kind: "thread.created",
    origin: "hub",
    ...base,
    handle: target.aliases[0],
    role: "thread",
    mode: "worktree",
  });
  // The successor waited on another thread, so the hub noted what its brief quoted.
  append(dir, "demo", {
    kind: "thread.handed",
    origin: "hub",
    thread: to,
    after: ["t-00000001"],
    upTo: 1,
  });
  append(dir, "demo", { kind: "state", origin: "agent", ...base, turn: 1, state: "review_ready" });
  append(dir, "demo", { kind: "turn.finished", origin: "hub", ...base, turn: 1, status: "done" });
  const run = (op: object) => {
    assert.ok(ingestTurn(dir, coord, "@casm " + JSON.stringify(op), "done", null, false).ok);
    return readEvents(dir, "demo").at(-2)!;
  };
  assert.equal(run(link).kind, "thread.handoff");
  append(dir, "demo", {
    kind: "thread.closed",
    origin: "human",
    thread: to,
    verdict: "adopted",
    merged: { branch: "casm/target", commit: "a".repeat(40) },
    cleaned: true,
    pushed: true,
  });
  git(repoPath, "branch", "casm/c00c49cb");
  const refused = run(close);
  assert.equal(refused.kind, "protocol.rejected");
  assert.match(JSON.stringify(refused), /セッションを確認できません/);
  git(repoPath, "branch", "-D", "casm/c00c49cb");
  const end = run(close);
  assert.equal(end.kind, "thread.closed", JSON.stringify(end));
  assert.equal(end.handedTo, to);
  assert.equal(deriveThread(readEvents(dir, "demo"), thread, () => null).state, "done");
});

test("ledger append rechecks a live lock and earlier lines, without changing manual policy", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { dir } = box;
  function create(id: string) {
    const handle = parentRecord(dir, null);
    const record = requireRecord(dir, handle);
    const role = id === "coord" ? "coordinator" : "thread";
    record.project = { name: "demo", role, thread: id };
    const base = { thread: id, casmId: record.casmId };
    append(dir, "demo", {
      kind: "thread.created",
      origin: "hub",
      ...base,
      handle,
      role,
      mode: record.mode,
    });
    if (id !== "coord") {
      append(dir, "demo", {
        kind: "state",
        origin: "agent",
        ...base,
        turn: 1,
        state: id === thread ? "blocked" : "review_ready",
        ...(id === thread && { waitFor: "coordinator" }),
      });
      append(dir, "demo", {
        kind: "turn.finished",
        origin: "hub",
        ...base,
        turn: 1,
        status: "done",
      });
      record.turns.push({
        status: "done",
        reason: null,
        result: null,
        startedAt: null,
        finishedAt: null,
        promptFirstLine: null,
        promptSha256: null,
      });
    }
    saveRecord(dir, record);
    return record;
  }
  const coord = create("coord");
  const original = create(thread);
  create(to);
  append(dir, "demo", { kind: "thread.closed", origin: "hub", thread: to, auto: true });
  function run(...ops: object[]) {
    assert.ok(
      ingestTurn(
        dir,
        coord,
        ops.map((o) => "@casm " + JSON.stringify(o)).join("\n"),
        "done",
        null,
        false,
      ).ok,
    );
    return readEvents(dir, "demo").at(-2)!;
  }
  assert.equal(run(close).kind, "protocol.rejected");
  const requested = run({
    kind: "thread.new",
    work: "impl",
    routeReason: "テスト",
    agent: "codex",
    title: "比較",
    brief: "比較",
    handoffFrom: thread,
  });
  assert.equal(requested.kind, "thread.requested");
  assert.equal(requested.handoffFrom, thread);
  assert.equal(run(link).kind, "protocol.rejected");
  append(dir, "demo", {
    kind: "thread.refused",
    origin: "hub",
    thread: "coord",
    about: requested.seq,
  });
  assert.equal(run(link).kind, "thread.handoff");
  assert.match(deliverySummary(dir, "demo"), /manual.*引き継ぎ済みとして終了できます/s);
  const release = acquireLock(dir, original.aliases[0]!);
  try {
    assert.equal(run(close).kind, "protocol.rejected");
  } finally {
    release();
  }
  assert.equal(run({ kind: "thread.send", thread, text: "追加" }, close).kind, "protocol.rejected");
  const seq = readEvents(dir, "demo").find((e) => e.kind === "message")!.seq;
  assert.match(deliverySummary(dir, "demo"), /未配達/);
  const end = run({ kind: "message.withdraw", thread, seqs: [seq] }, close);
  assert.equal(end.kind, "thread.closed");
  assert.equal(end.handedTo, to);
  assert.equal(end.verdict, undefined);
  coord.status = "running";
  coord.pid = process.pid;
  coord.processStart = processStart(process.pid);
  saveRecord(dir, coord);
  await sweep(dir, box.env, "demo", hubOnce);
  assert.ok(
    !readEvents(dir, "demo").some(
      (e) => e.kind === "report" && e.about === thread && e.state === "done",
    ),
  );
  assert.equal(
    run({
      kind: "thread.new",
      work: "impl",
      routeReason: "テスト",
      agent: "codex",
      title: "後続",
      brief: "後続",
      after: [thread],
    }).kind,
    "protocol.rejected",
  );
});
