import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { allThreads, newThread } from "../src/project/thread.ts";
import { wakeBody } from "../src/project/body.ts";
import { cardsOf } from "../src/project/derive.ts";
import { answer } from "../src/project/human.ts";
import { projectAppendix } from "../src/project/instructions.ts";
import { append, readEvents } from "../src/project/store.ts";
import { start, wait } from "../src/run.ts";
import { DEFAULT_INSTRUCTIONS } from "../src/profile.ts";
import { readRecord, recordPath } from "../src/state.ts";
import { cli } from "./helpers.ts";
import { human, projectBox } from "./project-helpers.ts";

const line = (value: object): string => `@casm ${JSON.stringify(value)}`;
const askLine = line({
  kind: "ask",
  question: "どちらで進めますか",
  options: [
    { label: "A", consequence: "a" },
    { label: "B", consequence: "b" },
  ],
  recommended: 0,
  irreversible: true,
});

test("thread new spawns a background worker and records the thread", async () => {
  const box = projectBox();
  try {
    box.setResult("done");
    const out = await cli(box.env, ["thread", "new", "demo", "codex", "--title", "t", "--", "x"]);
    assert.equal(out.code, 0, out.stderr);
    const result = JSON.parse(out.stdout) as { thread: string; handle: string; state: string };
    assert.match(result.thread, /^t-[0-9a-f]{8}$/);
    assert.equal(result.state, "working");
    const created = readEvents(box.dir, "demo").find((e) => e.kind === "thread.created")!;
    assert.equal(created.handle, result.handle);
    assert.equal(created.origin, "agent");
    const casmId = created.casmId as string;
    await wait(result.handle, 10, box.dir);
    const record = readRecord(box.dir, casmId);
    assert.deepEqual(record.project, {
      name: "demo",
      thread: result.thread,
      role: "thread",
      title: "t",
    });
    assert.equal(record.mode, "worktree");
  } finally {
    box.cleanup();
  }
});

test("cwd around the state directory is refused", async () => {
  const box = projectBox();
  try {
    for (const cwd of [box.dir, box.root]) {
      const out = await cli(box.env, [
        "thread",
        "new",
        "demo",
        "codex",
        "--read-only",
        "--cwd",
        cwd,
        "--",
        "x",
      ]);
      assert.equal(out.code, 2, cwd);
    }
    assert.equal(readEvents(box.dir, "demo").length, 0);
  } finally {
    box.cleanup();
  }
});

test("spawn failure marks the thread failed", async () => {
  const box = projectBox();
  try {
    const out = await cli(box.env, ["thread", "new", "demo", "opencode", "--", "x"]);
    assert.equal(out.code, 1);
    const [view] = allThreads(box.dir, "demo").filter((v) => v.thread !== "coord");
    assert.equal(view!.state, "failed");
    assert.match(view!.reason!, /OpenCode Go model/);
  } finally {
    box.cleanup();
  }
});

test("ingest runs without hub and removes the lines from the result", async () => {
  const box = projectBox();
  try {
    box.setResult(`本文\n${askLine}\n${line({ kind: "post", text: "調べた" })}`);
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "x",
      origin: "human",
    });
    const done = await wait(created.handle, 10, box.dir);
    assert.equal(done.record.result, "本文");
    const kinds = readEvents(box.dir, "demo").map((e) => e.kind);
    assert.deepEqual(kinds, ["thread.created", "ask", "post", "turn.finished"]);
    const view = allThreads(box.dir, "demo").find((v) => v.thread === created.thread)!;
    assert.equal(view.state, "blocked");
    // codex is judged by its items now; this turn used no tool.
    assert.equal(view.tainted, false);
  } finally {
    box.cleanup();
  }
});

test("an ask about a step that can be undone goes on with the recommendation until overturned", async () => {
  const box = projectBox();
  try {
    const proceed = line({
      kind: "ask",
      question: "どちらで進めますか",
      options: [
        { label: "A", consequence: "a" },
        { label: "B", consequence: "b" },
      ],
      recommended: 0,
    });
    box.setResult(`${proceed}\n${proceed}`);
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "x",
      origin: "human",
    });
    await wait(created.handle, 10, box.dir);
    const asks = readEvents(box.dir, "demo").filter((e) => e.kind === "ask");
    assert.deepEqual(
      asks.map((e) => e.irreversible),
      [false, false],
    );
    const view = () => allThreads(box.dir, "demo").find((v) => v.thread === created.thread)!;
    assert.notEqual(view().state, "blocked");
    assert.deepEqual(
      view().cards.map((c) => [c.proceeding, c.answered]),
      [
        [true, null],
        [true, null],
      ],
    );
    // Picking the recommendation only confirms what the thread did: nothing to deliver.
    answer(box.dir, "demo", `c-${asks[0]!.seq}`, "1", {}, human);
    assert.deepEqual(view().undelivered, []);
    // Another option overturns it and reaches the thread.
    answer(box.dir, "demo", `c-${asks[1]!.seq}`, "2", {}, human);
    const [delivered] = view().undelivered;
    assert.equal(delivered?.kind, "card.answered");
    const events = readEvents(box.dir, "demo");
    const body = wakeBody(
      "demo",
      created.thread,
      [delivered!],
      cardsOf(events),
      new Map([[created.thread, view()]]),
      events,
    );
    assert.match(body.text, /推奨の「A」で進めた分を、この答えに合わせてやり直す/);
  } finally {
    box.cleanup();
  }
});

test("ingest failure keeps the lines", async () => {
  const box = projectBox();
  try {
    box.setResult(line({ kind: "post", text: "p" }));
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "x",
      origin: "human",
    });
    chmodSync(join(box.dir, "projects", "demo", "events.jsonl"), 0o644);
    const done = await wait(created.handle, 10, box.dir);
    assert.equal(done.record.status, "failed");
    assert.match(done.record.result!, /^@casm /);
    assert.match(done.record.reason!, /project ingest failed/);
    chmodSync(join(box.dir, "projects", "demo", "events.jsonl"), 0o600);
    const view = allThreads(box.dir, "demo").find((v) => v.thread === created.thread)!;
    assert.equal(view.state, "failed");
  } finally {
    box.cleanup();
  }
});

test("the coordinator leaves Git operations to the hub for conflicts it expanded", () => {
  const role = projectAppendix({ name: "demo", thread: "coord", role: "coordinator" });
  assert.match(
    role,
    /hub が展開した衝突については、担当に git merge・git add・コミットやその許可の ask を頼まない/,
  );
});

test("project threads get the appendix on start and resume", async () => {
  // wait() returns once the worker saved its record, which is before it drops the session lock;
  // projectBox turns the resume's wait for that lock off, so this test turns it back on.
  const box = projectBox({ CASM_LOCK_SETTLE_MS: "2000" });
  try {
    box.setResult("ok");
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "claude",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await wait(created.handle, 10, box.dir);
    const appendix = (index: number): string => {
      const args = box.logs()[index]!.args;
      return args[args.indexOf("--append-system-prompt") + 1]!;
    };
    assert.match(appendix(0), /\[casm project\]/);
    assert.match(appendix(0), /"kind":"ask"/);
    const { resume } = await import("../src/run.ts");
    await resume(created.handle, "more", 30, box.env, box.dir);
    assert.match(appendix(1), /\[casm project\]/);
    const codex = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await wait(codex.handle, 10, box.dir);
    const agents = readFileSync(join(box.dir, "codex-home-demo-thread", "AGENTS.md"), "utf8");
    assert.match(agents, /\[casm project\]/);
    assert.match(agents, /review_ready に先立つ post と連携先への send.*インターフェース/);
    assert.match(agents, /完了や取り込みの連絡.*依頼文の範囲で追従/);
    assert.match(agents, /自分の変更を残したまま担当箇所を編集/);
    assert.match(
      agents,
      /hub がデフォルトブランチとの衝突を展開したら.*統合コミットは hub に任せ.*ask で求めない/,
    );
    assert.match(agents, /git rebase.*worker は実行しない.*ask/);
    assert.match(
      agents,
      /hub が衝突を展開しておらず、調整役か人がデフォルトブランチの取り込みを頼んだときに限り.*git merge --no-ff --no-commit で origin\/<デフォルトブランチ>（origin がなければ <デフォルトブランチ>）を取り込み.*ask なしで進めてよい/,
    );
    assert.match(agents, /共用の \.git への書き込みを含む.*fetch はせず、頼まれていないのに自分から取り込まない/);
    assert.match(agents, /デフォルトブランチやほかのブランチへの merge、push、PR、履歴の書き換え.*今までどおり確かめる/);
  } finally {
    box.cleanup();
  }
});

test("plain spawn keeps the default instructions and the shared codex home", async () => {
  const box = projectBox();
  try {
    const record = await start(
      { agent: "claude", prompt: "x", mode: "read-only", cwd: box.repo },
      box.env,
      box.dir,
    );
    assert.equal(record.project, null);
    const args = box.logs()[0]!.args;
    assert.equal(args[args.indexOf("--append-system-prompt") + 1], DEFAULT_INSTRUCTIONS);
    const codex = await start(
      { agent: "codex", prompt: "x", mode: "read-only", cwd: box.repo },
      box.env,
      box.dir,
    );
    assert.equal(codex.workerHome, join(box.dir, "codex-home"));
  } finally {
    box.cleanup();
  }
});

test("records without project read as null", async () => {
  const box = projectBox();
  try {
    const record = await start(
      { agent: "claude", prompt: "x", mode: "read-only", cwd: box.repo },
      box.env,
      box.dir,
    );
    const path = recordPath(box.dir, record.casmId);
    const raw = JSON.parse(readFileSync(path, "utf8"));
    delete raw.project;
    writeFileSync(path, JSON.stringify(raw), { mode: 0o600 });
    assert.equal(readRecord(box.dir, record.casmId).project, null);
    const status = await cli(box.env, ["status", record.aliases[0]!]);
    assert.equal("project" in JSON.parse(status.stdout), false);
  } finally {
    box.cleanup();
  }
});

const speak = (text: string) => ({
  type: "assistant",
  message: { content: [{ type: "text", text }] },
});
const webFetch = {
  type: "assistant",
  message: { content: [{ type: "tool_use", name: "WebFetch", input: { url: "x" } }] },
};
test("taint comes from a web tool or from the hub's taint floor", async () => {
  const box = projectBox({ FAKE_EVENTS: JSON.stringify([speak("a"), webFetch]) });
  try {
    box.setResult(line({ kind: "post", text: "p" }));
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "claude",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    await wait(created.handle, 10, box.dir);
    const post = () => readEvents(box.dir, "demo").findLast((e) => e.kind === "post")!;
    assert.equal(post().tainted, true);
    const clean = await newThread(
      box.dir,
      { ...box.env, FAKE_EVENTS: "[]" },
      { project: "demo", agent: "claude", brief: "x", origin: "human", mode: "read-only" },
    );
    await wait(clean.handle, 10, box.dir);
    assert.equal(post().tainted, false);
    const floor = await newThread(
      box.dir,
      { ...box.env, FAKE_EVENTS: "[]", CASM_PROJECT_TAINTED: "0", PEDUM_PROJECT_TAINTED: "1" },
      { project: "demo", agent: "claude", brief: "x", origin: "human", mode: "read-only" },
    );
    await wait(floor.handle, 10, box.dir);
    assert.equal(post().tainted, true);
  } finally {
    box.cleanup();
  }
});

test("stale session lines are rejected", async () => {
  const box = projectBox({ FAKE_DELAY_MS: "300" });
  try {
    box.setResult(line({ kind: "post", text: "old" }));
    const created = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "x",
      origin: "human",
      mode: "read-only",
    });
    append(box.dir, "demo", {
      kind: "thread.created",
      origin: "hub",
      thread: created.thread,
      casmId: "00000000-0000-4000-8000-000000000000",
      handle: "codex:casm-00000000-0000-4000-8000-000000000000",
    });
    await wait(created.handle, 10, box.dir);
    const kinds = readEvents(box.dir, "demo").map((e) => [e.kind, e.reason]);
    assert.deepEqual(kinds.slice(2), [["protocol.rejected", "stale session"]]);
    assert.equal(existsSync(join(box.dir, "projects", "demo")), true);
  } finally {
    box.cleanup();
  }
});
