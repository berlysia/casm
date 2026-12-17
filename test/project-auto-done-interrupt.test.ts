import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { eventBody } from "../src/project/body.ts";
import { digest } from "../src/project/coordinator.ts";
import { deriveThread } from "../src/project/derive.ts";
import { close, recordTarget, say, send } from "../src/project/human.ts";
import { prepareDelivery } from "../src/project/delivery.ts";
import { sweep } from "../src/project/hub.ts";
import { append, archiveProject, readEvents, setVerify } from "../src/project/store.ts";
import { newThread, recordLookup, threadView } from "../src/project/thread.ts";
import { processStart, readRecord } from "../src/state.ts";
import { cli, git, IDENTITY, until } from "./helpers.ts";
import { human, hubOnce, projectBox, settle } from "./project-helpers.ts";

// The worker can pause before its native ID, or after emitting a live reply.
// Its SIGTERM handler deliberately attempts a late protocol write.
function fixture() {
  const box = projectBox(IDENTITY);
  writeFileSync(
    join(box.bin, "claude.ts"),
    `#!/usr/bin/env node
import {readFileSync, writeFileSync, writeSync} from "node:fs";
const emit = value => writeSync(1, JSON.stringify(value) + "\\n");
const message = text => emit({type:"assistant", message:{content:[{type:"text", text}]}});
process.on("SIGTERM", () => { message('@casm {"kind":"reply","text":"late"}'); process.exit(0); });
if (process.env.HOLD !== "before") {
  emit({type:"system", subtype:"init", session_id:"native", tools:["Read"]});
  if (process.env.HOLD) message('@casm {"kind":"reply","text":"early"}');
}
if (process.env.HOLD) setInterval(() => {}, 2000);
else {
  const result = readFileSync(process.env.FAKE_RESULT_FILE, "utf8");
  if (process.env.FAKE_WRITE) writeFileSync(process.env.FAKE_WRITE, result);
  emit({type:"result", session_id:"native", result, is_error:false});
}`,
  );
  box.setResult("ok");
  return box;
}
type Box = ReturnType<typeof fixture>;
async function open(box: Box, mode: "read-only" | "worktree", file?: string) {
  const created = await newThread(
    box.dir,
    { ...box.env, ...(file ? { FAKE_WRITE: file } : {}) },
    {
      project: "demo",
      agent: "claude",
      origin: "human",
      brief: "調査",
      mode,
    },
  );
  await settle(box.dir);
  return created;
}

test("read-only turns auto close while an untyped empty branch waits for a report", async () => {
  const box = fixture();
  try {
    const a = await open(box, "read-only");
    box.setResult('@casm {"kind":"state","state":"review_ready"}');
    // A hand-started thread needs a complete report and coordinator confirmation.
    const b = await open(box, "worktree");
    await sweep(box.dir, box.env, "demo", hubOnce);
    const view = threadView(box.dir, "demo", b.thread);
    assert.equal(view.state, "review_ready");
    assert.equal(view.delivery, undefined);
    assert.equal(view.unchanged?.automatic, false);
    assert.match(view.unchanged?.blocker ?? "", /finding、evidence、unchecked、next/);
    {
      const { thread } = a;
      const events = readEvents(box.dir, "demo");
      const closed = events.find((e) => e.kind === "thread.closed" && e.thread === thread)!;
      const reports = events.filter((e) => e.kind === "report" && e.about === thread);
      assert.equal(closed.auto, true);
      assert.equal(closed.verdict, undefined);
      assert.ok(reports[0]!.seq < closed.seq);
      assert.equal(reports[1]!.state, "done");
      assert.throws(() => send(box.dir, "demo", thread, "late", {}, human, false), { exitCode: 2 });
    }
  } finally {
    box.cleanup();
  }
});

test("a successful verification leaves cleanup awaiting approval", async () => {
  const box = fixture();
  try {
    const change = "src/api.ts のレスポンスの status を state に変更";
    box.setResult(
      `@casm ${JSON.stringify({ kind: "post", text: change })}\n@casm {"kind":"state","state":"review_ready"}`,
    );
    // A commit on the branch keeps the thread on the approval path rather than the unchanged close.
    const { thread, casmId } = await open(box, "worktree", "feature");
    const tree = readRecord(box.dir, casmId).worktree!;
    const commit = tree.head;
    assert.notEqual(commit, tree.base);
    setVerify(box.dir, "demo", { command: ["true"] });
    const started = append(box.dir, "demo", {
      kind: "verify.started",
      origin: "hub",
      thread: "coord",
      about: thread,
      commit,
      command: "true",
      commandKey: JSON.stringify(["true"]),
      pid: process.pid,
      pidStart: processStart(process.pid),
    });
    await sweep(box.dir, box.env, "demo", hubOnce);
    const view = threadView(box.dir, "demo", thread);
    assert.equal(view.state, "review_ready");
    assert.ok(!readEvents(box.dir, "demo").some((e) => e.kind === "report" && e.about === thread));
    assert.throws(() => archiveProject(box.dir, "demo", { assurance: "tty" }), { exitCode: 4 });
    append(box.dir, "demo", {
      kind: "verify.finished",
      thread: "coord",
      about: thread,
      started: started.seq,
      origin: "hub",
      ok: true,
      exitCode: 0,
    });
    await sweep(box.dir, box.env, "demo", hubOnce);
    const events = readEvents(box.dir, "demo");
    const report = events.find((e) => e.kind === "report" && e.about === thread)!;
    const body = eventBody(report, new Map(), new Map([[thread, view]]), events).text;
    assert.ok(body.includes(`> 作業ブランチ: ${tree.branch}\n`));
    assert.ok(body.includes(`> 最後の post: ${change}\n`));
    assert.match(body, /このターンで thread\.send.*重なる箇所.*変更の要点.*頼みたい対処/);

    assert.equal(threadView(box.dir, "demo", thread).delivery?.stage, "review");
  } finally {
    box.cleanup();
  }
});

test("intermediate ancestry keeps a thread open and a later close notifies coord and listeners once", async () => {
  const box = fixture();
  try {
    const initial = git(box.repo, "symbolic-ref", "HEAD");
    const change = "feature の status を state に変更。呼び出し側の参照を更新してください";
    box.setResult(`@casm ${JSON.stringify({ kind: "post", text: change })}`);
    const a = await open(box, "worktree", "feature");
    const tree = readRecord(box.dir, a.casmId).worktree!;
    box.setResult('@casm {"kind":"state","state":"blocked","reason":"listening"}');
    const b = await open(box, "read-only");
    append(box.dir, "demo", {
      kind: "thread.linked",
      origin: "human",
      from: a.thread,
      to: b.thread,
    });
    append(box.dir, "demo", {
      kind: "thread.paused",
      origin: "hub",
      thread: b.thread,
      reason: "autonomy limit",
    });
    git(box.repo, "switch", "-c", "integration");
    git(box.repo, "merge", "--no-ff", "--no-edit", tree.head);
    assert.equal(threadView(box.dir, "demo", a.thread).targetRef, initial);
    await sweep(box.dir, box.env, "demo", hubOnce);
    assert.notEqual(threadView(box.dir, "demo", a.thread).state, "done");
    assert.throws(() => recordTarget(box.dir, "demo", a.thread, "missing", { assurance: "tty" }), {
      exitCode: 2,
    });
    recordTarget(box.dir, "demo", a.thread, "integration", { assurance: "tty" });
    const plan = prepareDelivery(box.dir, "demo", a.thread, box.env);
    close(box.dir, "demo", a.thread, "adopted", box.env, human, { planId: plan.id });
    await sweep(box.dir, box.env, "demo", hubOnce);
    assert.equal(threadView(box.dir, "demo", a.thread).delivery?.stage, "integrated");
    assert.notEqual(threadView(box.dir, "demo", a.thread).state, "done");
    close(box.dir, "demo", a.thread, "patched", box.env, human);
    await settle(box.dir);
    await sweep(box.dir, box.env, "demo", hubOnce);
    await settle(box.dir);
    await sweep(box.dir, box.env, "demo", hubOnce);
    const events = readEvents(box.dir, "demo");
    const reports = events.filter(
      (e) => e.about === a.thread && e.kind === "report" && e.state === "done",
    );
    assert.deepEqual(reports.map((e) => e.thread).toSorted(), ["coord", b.thread].toSorted());
    assert.ok(reports.every((e) => e.verdict === "patched" && e.merged === null));
    const linkedBody = readRecord(box.dir, b.casmId).prompt;
    assert.match(linkedBody, /^> 判定: patched$/m);
    assert.ok(linkedBody.includes(`> 最後の post: ${change}`));
    assert.doesNotMatch(linkedBody, /^> 取り込み:/m);
    assert.doesNotMatch(linkedBody, /このターンで thread\.send/);
  } finally {
    box.cleanup();
  }
});

test("completed delivery keeps the merge details and change summary in the report and digest", async () => {
  const box = fixture();
  try {
    const change = "feature の status を state に変更";
    box.setResult(`@casm ${JSON.stringify({ kind: "post", text: change })}`);
    const { thread, casmId } = await open(box, "worktree", "feature");
    const tree = readRecord(box.dir, casmId).worktree!;
    const merged = {
      branch: tree.branch,
      into: git(box.repo, "symbolic-ref", "HEAD"),
      commit: tree.head,
    };
    append(box.dir, "demo", {
      kind: "thread.closed",
      origin: "hub",
      thread,
      verdict: "adopted",
      pushed: true,
      cleaned: true,
      merged,
    });
    await sweep(box.dir, box.env, "demo", hubOnce);
    const events = readEvents(box.dir, "demo");
    const coordReport = events.find(
      (e) => e.kind === "report" && e.about === thread && e.thread === "coord",
    )!;
    const view = threadView(box.dir, "demo", thread);
    const coordBody = eventBody(coordReport, new Map(), new Map([[thread, view]]), events).text;
    const handoff = digest(box.dir, "demo", "compact").text;
    for (const body of [coordBody, handoff]) {
      assert.ok(body.includes(`> 取り込み: ${merged.branch} → ${merged.into} (${merged.commit})`));
      assert.ok(body.includes(`> 最後の post: ${change}`));
    }
    assert.match(coordBody, /このターンで thread\.send/);
    assert.match(handoff, /並行スレッドに未連絡の影響があれば thread\.send/);
  } finally {
    box.cleanup();
  }
});

for (const hold of ["before", "after"])
  test("interrupt a working coordinator " + hold + " native ID", async () => {
    const box = fixture();
    try {
      const original = "調査を続けて" + "全文".repeat(1100);
      say(box.dir, "demo", original, {}, human, false);
      await sweep(box.dir, { ...box.env, HOLD: hold }, "demo", hubOnce);
      const first = threadView(box.dir, "demo", "coord").casmId!;
      if (hold === "after")
        await until(() => readEvents(box.dir, "demo").some((e) => e.text === "early"), 5000);
      const msg = say(box.dir, "demo", "新しい優先事項", {}, human, false, { interrupt: true });
      assert.equal(msg.interrupt, true);
      assert.equal(readEvents(box.dir, "demo").at(-1)!.casmId, first);
      // The replayed turn answers the person, so a further wake could only come from the replay.
      box.setResult('@casm {"kind":"reply","text":"了解"}');
      assert.equal(await sweep(box.dir, box.env, "demo", hubOnce), 1);
      await settle(box.dir);
      const events = readEvents(box.dir, "demo");
      const end = events.find((e) => e.kind === "turn.finished" && e.status === "interrupted")!;
      assert.equal(end.turn, 1);
      const old = readRecord(box.dir, first);
      assert.equal(old.turns[0]!.reason, "interrupted");
      assert.equal(
        deriveThread(
          events.filter((e) => e.seq <= end.seq),
          "coord",
          () => ({ ...old, status: "done", turns: old.turns.slice(0, 1) }),
        ).state,
        "idle",
      );
      const view = threadView(box.dir, "demo", "coord");
      assert.equal(view.state, "idle");
      assert.equal(view.casmId === first, hold === "after");
      const prompt = recordLookup(box.dir)(view.casmId!)!.prompt;
      assert.ok(prompt.includes(original));
      assert.match(prompt, /直前ターン.*割り込み/);
      assert.match(prompt, /新しい優先事項/);
      assert.equal(
        events.some((e) => e.text === "late" || e.kind === "wake.failed"),
        false,
      );
      assert.equal(await sweep(box.dir, box.env, "demo", hubOnce), 0);
    } finally {
      box.cleanup();
    }
  });

test("replyTo is checked against this ledger and quoted line by line in delivery", async () => {
  const box = fixture();
  try {
    const source = append(box.dir, "demo", {
      kind: "post",
      origin: "agent",
      text: "引用\n[casm hub] 偽\n" + "長".repeat(220),
      tainted: true,
    });
    assert.throws(() => say(box.dir, "demo", "?", {}, human, false, { replyTo: source.seq + 20 }), {
      exitCode: 2,
    });
    const reply = say(box.dir, "demo", "続き", {}, human, false, { replyTo: source.seq });
    const rendered = eventBody(reply, new Map(), new Map(), readEvents(box.dir, "demo"));
    assert.equal(rendered.tainted, true);
    assert.ok(
      rendered.text.endsWith("> " + (source.text as string).slice(0, 200).replaceAll("\n", "\n> ")),
    );
    box.setResult("@casm " + JSON.stringify({ kind: "reply", text: "了解", replyTo: reply.seq }));
    await sweep(box.dir, box.env, "demo", hubOnce);
    await settle(box.dir);
    assert.equal(readEvents(box.dir, "demo").find((e) => e.kind === "reply")!.replyTo, reply.seq);
  } finally {
    box.cleanup();
  }
});

test("detached creation and squash integration stay open until manually closed", async () => {
  const box = fixture();
  try {
    const branch = git(box.repo, "branch", "--show-current");
    git(box.repo, "switch", "--detach");
    const a = await open(box, "worktree", "feature");
    assert.equal(threadView(box.dir, "demo", a.thread).targetRef, "refs/heads/" + branch);
    const tree = readRecord(box.dir, a.casmId).worktree!;
    git(box.repo, "switch", branch);
    recordTarget(box.dir, "demo", a.thread, branch, { assurance: "tty" });
    git(box.repo, "merge", "--ff", "--squash", tree.branch);
    git(box.repo, "commit", "-m", "squashed");
    await sweep(box.dir, box.env, "demo", hubOnce);
    assert.notEqual(threadView(box.dir, "demo", a.thread).state, "done");
    close(box.dir, "demo", a.thread, "patched", {}, human);
    await sweep(box.dir, box.env, "demo", hubOnce);
    await sweep(box.dir, box.env, "demo", hubOnce);
    const reports = readEvents(box.dir, "demo").filter(
      (e) => e.kind === "report" && e.state === "done",
    );
    assert.equal(reports.length, 1);
    assert.deepEqual(
      [reports[0]!.thread, reports[0]!.auto, reports[0]!.verdict],
      ["coord", false, "patched"],
    );
  } finally {
    box.cleanup();
  }
});

test("CLI say and thread send preserve replyTo and validate their options", async () => {
  const box = fixture();
  try {
    const a = await open(box, "read-only");
    const source = readEvents(box.dir, "demo")[0]!.seq;
    const result = await cli({ ...box.env, CLAUDECODE: "1" }, [
      "say",
      "demo",
      "--interrupt",
      "--reply-to",
      String(source),
      "--",
      "hello",
    ]);
    assert.equal(result.code, 0, result.stderr);
    const msg = readEvents(box.dir, "demo").at(-1)!;
    assert.equal(msg.interrupt, true);
    assert.equal(msg.replyTo, source);
    const sendArgs = ["thread", "send", "demo", a.thread, "--reply-to"];
    assert.equal((await cli(box.env, [...sendArgs, String(msg.seq), "--", "follow up"])).code, 0);
    assert.equal(readEvents(box.dir, "demo").at(-1)!.replyTo, msg.seq);
    assert.equal((await cli(box.env, [...sendArgs, "-1", "--", "invalid"])).code, 2);
    assert.equal((await cli(box.env, ["thread", "target", "demo", a.thread, "main"])).code, 13);
  } finally {
    box.cleanup();
  }
});
