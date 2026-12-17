import assert from "node:assert/strict";
import { test } from "node:test";
import { coordinationCheck } from "../src/project/coordination.ts";
import { runHub } from "../src/project/hub.ts";
import { say } from "../src/project/human.ts";
import { readEvents, setVerify } from "../src/project/store.ts";
import { allThreads, newThread } from "../src/project/thread.ts";
import { projectBox, human, hubOnce, settle } from "./project-helpers.ts";

async function waiting(box: ReturnType<typeof projectBox>, waitFor: string) {
  const cycle = async () => {
    const { woke } = await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    return woke;
  };
  box.setResult('@casm {"kind":"reply","text":"了解"}');
  say(box.dir, "demo", "開始", {}, human, false);
  assert.equal(await cycle(), 1);
  box.setResult(
    "@casm " +
      JSON.stringify({
        kind: "state",
        state: "blocked",
        waitFor,
        reason: "検査設定待ち",
        ...(waitFor === "human" && {
          task: "撮影を有効にしてください",
          steps: "プロジェクトの検査設定",
          result: "撮影を有効にしたか知らせてください",
        }),
      }),
  );
  const { thread } = await newThread(box.dir, box.env, {
    project: "demo",
    agent: "codex",
    brief: "調査",
    origin: "human",
    mode: "read-only",
  });
  await settle(box.dir);
  box.setResult("ok");
  assert.equal(await cycle(), 1);
  const views = allThreads(box.dir, "demo");
  const events = readEvents(box.dir, "demo");
  const receipt = events.findLast((e) => e.kind === "delivered" && e.thread === "coord")!;
  assert.equal(views.find((v) => v.thread === thread)?.waitFor, waitFor);
  return { cycle, thread, views, events, receipt };
}

test("a stalled coordinator gets one reminder per unanswered report, never a worker wake", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { events, views, thread, receipt } = await waiting(box, "coordinator");
  const at = Date.parse(receipt.at) + 15 * 60_000;
  assert.equal(coordinationCheck(events, views, at - 1), null);
  const check = coordinationCheck(events, views, at)!;
  assert.deepEqual(check.targets, [thread]);
  assert.equal(check.settings, false);
  const seq = events.at(-1)!.seq + 1;
  assert.equal(coordinationCheck([...events, { ...receipt, kind: "reply", seq }], views, at), null);
  assert.equal(
    coordinationCheck([...events, { ...check, seq, v: 1, at: receipt.at }], views, at + 3600000),
    null,
  );
  assert.equal(
    coordinationCheck(
      events,
      views.map((v) => (v.thread === thread ? { ...v, undelivered: [receipt] } : v)),
      at,
    ),
    null,
  );
  assert.equal(
    coordinationCheck(
      events,
      views.map((v) => (v.thread === "coord" ? { ...v, state: "paused" } : v)),
      at,
    ),
    null,
  );
});

test("a human wait stays quiet until verify changes; no command, endorsement or repeated wake", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { events, views, cycle, thread } = await waiting(box, "human");
  assert.equal(coordinationCheck(events, views, Date.now() + 3600000), null);
  const config = { command: ["node", "private-argument"], screenshot: true };
  setVerify(box.dir, "demo", config);
  const changed = readEvents(box.dir, "demo");
  const reminder = {
    ...changed.at(-1)!,
    seq: changed.at(-1)!.seq + 1,
    origin: "hub" as const,
    thread: "coord",
    kind: "coordination.check",
    unanswered: [1],
  };
  assert.deepEqual(coordinationCheck([...changed, reminder], views)?.targets, [thread]);
  assert.equal(await cycle(), 1);
  const prompt = box.logs().at(-1)!.args.at(-1)!;
  assert.match(prompt, /設定または方針が変わりました/);
  assert.match(prompt, /撮影あり/);
  assert.match(prompt, /個別の納品承認ではありません/);
  assert.match(prompt, new RegExp(thread + " 待ち先 human"));
  assert.doesNotMatch(prompt, /private-argument/);
  assert.equal(await cycle(), 0);
  setVerify(box.dir, "demo", config);
  assert.equal(await cycle(), 0);
  const checks = readEvents(box.dir, "demo").filter((e) => e.kind === "coordination.check");
  assert.equal(checks.length, 1);
  assert.equal(checks[0]!.thread, "coord");
  assert.equal(checks[0]!.origin, "hub");
  const policyChange = {
    ...events[0]!,
    kind: "policy.changed",
    origin: "human" as const,
    seq: checks[0]!.seq + 1,
    policy: { delivery: { mode: "manual" } },
  };
  assert.deepEqual(coordinationCheck([...events, checks[0]!, policyChange], views)?.targets, [
    thread,
  ]);
  assert.doesNotMatch(JSON.stringify(checks), /private-argument/);
  assert.equal(allThreads(box.dir, "demo").find((v) => v.thread === thread)?.turns, 1);
});
