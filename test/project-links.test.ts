import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { send } from "../src/project/human.ts";
import { runHub } from "../src/project/hub.ts";
import { append, projectPath, readEvents } from "../src/project/store.ts";
import { newThread, threadView } from "../src/project/thread.ts";
import { sessions } from "../src/run.ts";
import { human, hubOnce, projectBox, settle } from "./project-helpers.ts";

const line = (value: object): string => `@casm ${JSON.stringify(value)}`;
const kinds = (box: ReturnType<typeof projectBox>, kind: string) =>
  readEvents(box.dir, "demo").filter((e) => e.kind === kind);
async function open(box: ReturnType<typeof projectBox>, after: string[] = [], agent = "claude") {
  const created = await newThread(box.dir, box.env, {
    project: "demo",
    agent,
    brief: `brief ${after.join(",")}`,
    origin: "human",
    after,
  });
  await settle(box.dir);
  return created;
}
async function cycle(box: ReturnType<typeof projectBox>): Promise<void> {
  await runHub(box.dir, box.env, hubOnce);
  await settle(box.dir);
}

test("a thread after another waits, then starts with its branch and post", async () => {
  const box = projectBox();
  try {
    box.setResult(line({ kind: "state", state: "blocked", reason: "考え中" }));
    const a = await open(box);
    const b = await open(box, [a.thread]);
    assert.equal(b.state, "waiting");
    assert.equal(threadView(box.dir, "demo", b.thread).state, "waiting");
    assert.equal(
      sessions(box.dir).some((r) => r.casmId === b.casmId),
      false,
    );
    assert.equal(kinds(box, "thread.linked")[0]!.from, a.thread);
    await cycle(box);
    assert.equal(threadView(box.dir, "demo", b.thread).state, "waiting");
    // A reaches review_ready on its next turn.
    box.setResult(
      [
        line({ kind: "post", text: "API を足した" }),
        line({ kind: "state", state: "review_ready" }),
      ].join("\n"),
    );
    send(box.dir, "demo", a.thread, "続けて", {}, human, false);
    await cycle(box);
    assert.equal(threadView(box.dir, "demo", a.thread).state, "review_ready");
    box.setResult("ok");
    await cycle(box);
    const started = sessions(box.dir).find((r) => r.casmId === b.casmId);
    assert.ok(started);
    const body = box.logs().at(-1)!.args.at(-1)!;
    assert.match(body, new RegExp(`依存先 ${a.thread}（review_ready）`));
    assert.match(body, /^> ブランチ: casm\//m);
    assert.match(body, /^> 最後の post: API を足した/m);
    assert.match(body, /\[casm hub\] 依頼文\n\nbrief t-/);
  } finally {
    box.cleanup();
  }
});

test("a waiting thread fails when its dependency fails", async () => {
  const box = projectBox();
  try {
    box.setResult(line({ kind: "state", state: "blocked", reason: "考え中" }));
    const a = await open(box);
    const b = await open(box, [a.thread]);
    box.setResult(line({ kind: "state", state: "failed", reason: "無理" }));
    send(box.dir, "demo", a.thread, "続けて", {}, human, false);
    await cycle(box);
    await cycle(box);
    const view = threadView(box.dir, "demo", b.thread);
    assert.equal(view.state, "failed");
    assert.equal(view.reason, `dependency failed: ${a.thread}`);
    assert.ok(kinds(box, "report").some((e) => e.about === b.thread && e.state === "failed"));
    await assert.rejects(open(box, ["t-00000000"]), { exitCode: 2 });
    await assert.rejects(open(box, [a.thread]), { exitCode: 2 });
  } finally {
    box.cleanup();
  }
});

test("send reaches only linked threads", async () => {
  const box = projectBox();
  try {
    box.setResult(line({ kind: "state", state: "review_ready" }));
    // a and c leave a commit: a review_ready thread with nothing to adopt is closed by the hub at
    // once, and a closed thread takes no messages.
    const env: NodeJS.ProcessEnv = box.env;
    env.FAKE_WRITE = "out.txt";
    const a = await open(box);
    const c = await open(box);
    delete env.FAKE_WRITE;
    const b = await open(box, [a.thread]);
    box.setResult(
      [
        line({ kind: "send", to: a.thread, text: "見て" }),
        line({ kind: "send", to: c.thread, text: "x" }),
      ].join("\n"),
    );
    await cycle(box);
    const messages = kinds(box, "message").filter((e) => e.origin === "agent");
    assert.deepEqual(
      messages.map((e) => [e.thread, e.from]),
      [[a.thread, b.thread]],
    );
    assert.ok(kinds(box, "protocol.rejected").some((e) => e.reason === "no link to that thread"));
  } finally {
    box.cleanup();
  }
});

test("threads waking each other without the person are paused", async () => {
  const box = projectBox();
  try {
    const path = join(projectPath(box.dir, "demo"), "project.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.autonomy.coordinatorTurns = 2;
    writeFileSync(path, JSON.stringify(config));
    box.setResult("ok");
    const a = await open(box);
    const b = await open(box, [a.thread]);
    for (let i = 0; i < 3; i++) {
      append(box.dir, "demo", {
        kind: "message",
        origin: "agent",
        thread: a.thread,
        from: b.thread,
        text: `ping ${i}`,
      });
      await cycle(box);
    }
    assert.equal(threadView(box.dir, "demo", a.thread).state, "paused");
    send(box.dir, "demo", a.thread, "続けて", {}, human, false);
    await cycle(box);
    assert.notEqual(threadView(box.dir, "demo", a.thread).state, "paused");
  } finally {
    box.cleanup();
  }
});
