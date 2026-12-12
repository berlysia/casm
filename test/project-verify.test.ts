import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { say } from "../src/project/human.ts";
import { eventBody } from "../src/project/body.ts";
import { cardsOf, deriveAll, visible } from "../src/project/derive.ts";
import { runHub } from "../src/project/hub.ts";
import { projectPath, readConfig, readEvents, setVerify } from "../src/project/store.ts";
import type { Event } from "../src/project/store.ts";
import { newThread, recordLookup, threadView } from "../src/project/thread.ts";
import { verifyOf } from "../src/project/verify.ts";
import { human, hubOnce, projectBox, settle } from "./project-helpers.ts";

const IDENTITY = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
Object.assign(process.env, IDENTITY);
const READY = '終えた\n@casm {"kind":"state","state":"review_ready"}';

function configure(box: ReturnType<typeof projectBox>, verify: unknown): void {
  const path = join(projectPath(box.dir, "demo"), "project.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), verify }));
}
async function readyThread(box: ReturnType<typeof projectBox>, extra = {}): Promise<string> {
  box.setResult(READY);
  const created = await newThread(
    box.dir,
    { ...box.env, ...IDENTITY, FAKE_WRITE: "out.txt", ...extra },
    { project: "demo", agent: "codex", brief: "書いて", origin: "human", mode: "worktree" },
  );
  await settle(box.dir);
  assert.equal(threadView(box.dir, "demo", created.thread).state, "review_ready");
  return created.thread;
}
async function finished(box: ReturnType<typeof projectBox>, thread: string): Promise<Event> {
  for (let i = 0; i < 300; i++) {
    const done = readEvents(box.dir, "demo").find(
      (e) => e.kind === "verify.finished" && e.about === thread,
    );
    if (done !== undefined) return done;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("verify did not finish");
}
const node = (code: string): string[] => [process.execPath, "-e", code];

test("the hub runs the check on a review_ready branch once per commit and tells the coordinator", async () => {
  const box = projectBox();
  try {
    configure(box, { command: node("console.log('ok from', process.cwd())") });
    const thread = await readyThread(box);
    await runHub(box.dir, box.env, hubOnce);
    const done = await finished(box, thread);
    assert.equal(done.ok, true);
    assert.equal(done.exitCode, 0);
    // It ran in the thread's worktree, not the repository.
    assert.match(String(done.tail), /ok from .*worktrees/);
    const all = readEvents(box.dir, "demo");
    const started = all.filter((e) => e.kind === "verify.started" && e.about === thread);
    assert.equal(started.length, 1);
    assert.equal(verifyOf(all, thread)!.state, "passed");
    // A second sweep on the same commit does not run it again.
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    assert.equal(readEvents(box.dir, "demo").filter((e) => e.kind === "verify.started").length, 1);
    // The result is delivered to the coordinator.
    const list = deriveAll(readEvents(box.dir, "demo"), recordLookup(box.dir));
    const coord = list.find((v) => v.thread === "coord")!;
    assert.ok(coord.undelivered.some((e) => e.kind === "verify.finished"));
    const body = eventBody(
      done,
      cardsOf(visible(all)),
      new Map(list.map((v) => [v.thread, v])),
      all,
    );
    assert.match(body.text, /の確認（.*）: 通過/);
  } finally {
    box.cleanup();
  }
});

test("a failing check keeps the end of its output; a report says the check is coming", async () => {
  const box = projectBox();
  try {
    configure(box, { command: node("console.error('boom: 3 tests failed'); process.exit(3)") });
    const thread = await readyThread(box);
    await runHub(box.dir, box.env, hubOnce);
    const done = await finished(box, thread);
    assert.equal(done.ok, false);
    assert.equal(done.exitCode, 3);
    assert.match(String(done.tail), /3 tests failed/);
    const all = readEvents(box.dir, "demo");
    const list = deriveAll(all, recordLookup(box.dir));
    const views = new Map(list.map((v) => [v.thread, v]));
    const failedBody = eventBody(done, cardsOf(visible(all)), views, all);
    assert.match(failedBody.text, /失敗（exit 3）/);
    assert.match(failedBody.text, /3 tests failed/);
    const report = all.find((e) => e.kind === "report" && e.about === thread)!;
    assert.match(
      eventBody(report, cardsOf(visible(all)), views, all, "pnpm test").text,
      /確認（pnpm test）を走らせる。結果が届くまで人には渡さない/,
    );
  } finally {
    box.cleanup();
  }
});

test("a thread that read outside content is not run on the host", async () => {
  const box = projectBox();
  try {
    configure(box, { command: node("process.exit(0)") });
    const thread = await readyThread(box, { CASM_PROJECT_TAINTED: "1" });
    assert.equal(threadView(box.dir, "demo", thread).tainted, true);
    await runHub(box.dir, box.env, hubOnce);
    const all = readEvents(box.dir, "demo");
    assert.equal(all.filter((e) => e.kind === "verify.started").length, 0);
    assert.equal(verifyOf(all, thread)!.state, "skipped");
  } finally {
    box.cleanup();
  }
});

test("no verify in project.json runs nothing", async () => {
  const box = projectBox();
  try {
    const thread = await readyThread(box);
    await runHub(box.dir, box.env, hubOnce);
    assert.equal(verifyOf(readEvents(box.dir, "demo"), thread), null);
  } finally {
    box.cleanup();
  }
});

test("project verify is the person's to set; setVerify writes and clears it", async () => {
  const box = projectBox();
  const saved = process.env.XDG_STATE_HOME;
  try {
    const { main } = await import("../src/cli.ts");
    process.env.XDG_STATE_HOME = dirname(box.dir);
    // No terminal here, so setting is refused (exit 13); reading is open.
    assert.equal(await main(["project", "verify", "demo", "--", "pnpm", "test"]), 13);
    assert.equal(await main(["project", "verify", "demo"]), 0);
    setVerify(box.dir, "demo", { command: ["pnpm", "test"], timeoutSec: 60 });
    assert.deepEqual(readConfig(box.dir, "demo").verify, {
      command: ["pnpm", "test"],
      timeoutSec: 60,
    });
    setVerify(box.dir, "demo", undefined);
    assert.equal(readConfig(box.dir, "demo").verify, undefined);
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
    box.cleanup();
  }
});

for (const check of ["passed", "failed", "disabled", "skipped"] as const) {
  test(`review wakes a running project's coordinator once (verify ${check})`, async () => {
    const box = projectBox();
    try {
      box.setResult("ok");
      say(box.dir, "demo", "開始", {}, human, false);
      await runHub(box.dir, box.env, hubOnce);
      await settle(box.dir);
      const gate = join(box.root, "release");
      if (check !== "disabled")
        configure(box, {
          command: node(`setInterval(() => {
            if (require("node:fs").existsSync(${JSON.stringify(gate)}))
              process.exit(${check === "passed" ? 0 : 1});
          }, 20)`),
          timeoutSec: 10,
        });
      const thread = await readyThread(
        box,
        check === "skipped" ? { CASM_PROJECT_TAINTED: "1" } : {},
      );
      box.setResult("ok");
      const sweep = async () => {
        const { woke } = await runHub(box.dir, box.env, hubOnce);
        await settle(box.dir);
        return woke;
      };
      if (check === "passed" || check === "failed") {
        assert.equal(await sweep(), 0);
        assert.equal(verifyOf(readEvents(box.dir, "demo"), thread)?.state, "running");
        assert.equal(await sweep(), 0);
        writeFileSync(gate, "");
        assert.equal((await finished(box, thread)).ok, check === "passed");
      }
      assert.equal(await sweep(), 1);
      const prompt = box.logs().at(-1)!.args.at(-1)!;
      assert.match(prompt, /が review_ready になった/);
      assert.doesNotMatch(prompt, /このあと hub が/);
      if (check === "skipped") assert.match(prompt, /走らせなかった/);
      if (check === "passed" || check === "failed")
        assert.match(prompt, check === "passed" ? /通過/ : /失敗（exit 1/);
      assert.equal(await sweep(), 0);
    } finally {
      box.cleanup();
    }
  });
}
