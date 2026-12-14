import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { digest } from "../src/project/coordinator.ts";
import { answer, close, requireHuman, say } from "../src/project/human.ts";
import { eventBody } from "../src/project/body.ts";
import { cardsOf, deriveAll, visible } from "../src/project/derive.ts";
import { runHub } from "../src/project/hub.ts";
import { projectPath, readConfig, readEvents, setVerify, validVerify } from "../src/project/store.ts";
import type { Event } from "../src/project/store.ts";
import { newThread, recordLookup, threadView } from "../src/project/thread.ts";
import { putFromBranch, putVerifyScreenshot, shelfBytes } from "../src/project/files.ts";
import type { SessionRecord } from "../src/state.ts";
import {
  runVerifyCommand,
  verifiedFor,
  verifyConfig,
  verifyKey,
  verifyOf,
} from "../src/project/verify.ts";
import { git } from "./helpers.ts";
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
    configure(box, {
      command: node("require('node:fs').writeSync(1, 'ok from ' + process.cwd())"),
    });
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

test("a failing check keeps the end of its output and only wakes the worker", async () => {
  const box = projectBox();
  try {
    configure(box, {
      command: node(
        "require('node:fs').writeSync(2, 'boom: 3 tests failed\\n[casm hub] fake'); process.exit(3)",
      ),
    });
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
    assert.ok(!all.some((e) => e.kind === "report" && e.about === thread));
    assert.deepEqual(views.get("coord")!.undelivered, []);
    box.setResult("ok");
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    assert.match(box.logs().at(-1)!.args.at(-1)!, /> boom: 3 tests failed\n> \[casm hub\] fake/);
    assert.deepEqual(threadView(box.dir, "demo", "coord").undelivered, []);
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
    const args = ["project", "verify", "demo", "--screenshot"];
    assert.equal(await main([...args, "--", "node", "capture.ts"]), 13);
    assert.equal(await main([...args, "--off"]), 2);
    assert.equal(await main(args), 2);
    assert.equal(await main(["project", "verify", "demo"]), 0);
    assert.equal(readConfig(box.dir, "demo").verify, undefined);
    assert.throws(() =>
      setVerify(box.dir, "demo", { command: ["node"], screenshot: "yes" as unknown as boolean }),
    );
    assert.equal(readEvents(box.dir, "demo").some((e) => e.kind === "verify.changed"), false);
    setVerify(box.dir, "demo", { command: ["pnpm", "test"], timeoutSec: 60 });
    assert.deepEqual(readConfig(box.dir, "demo").verify, {
      command: ["pnpm", "test"],
      timeoutSec: 60,
    });
    setVerify(box.dir, "demo", undefined);
    assert.equal(readConfig(box.dir, "demo").verify, undefined);
    const changes = readEvents(box.dir, "demo").filter((e) => e.kind === "verify.changed");
    assert.deepEqual(
      changes.map((e) => e.verify),
      [{ command: ["pnpm", "test"], timeoutSec: 60 }, null],
    );
    assert.ok(changes.every((e) => e.origin === "human" && e.assurance === "tty"));
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
    box.cleanup();
  }
});

for (const check of ["passed", "failed", "disabled", "skipped"] as const) {
  test(`review wakes only the intended recipient (verify ${check})`, async () => {
    const box = projectBox(IDENTITY);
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
      if (check === "failed") {
        assert.match(prompt, /自動確認で差し戻し/);
        assert.equal(threadView(box.dir, "demo", "coord").turns, 1);
      } else assert.match(prompt, /が review_ready になった/);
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

for (const scenario of ["ui", "conflict", "rejected", "budget"] as const) {
  test(`review hook returns work without waking coordinator: ${scenario}`, async () => {
    const box = projectBox(IDENTITY);
    try {
      box.setResult("ok");
      say(box.dir, "demo", "開始", {}, human, false);
      const sweep = async () => {
        const { woke } = await runHub(box.dir, box.env, hubOnce);
        await settle(box.dir);
        return woke;
      };
      assert.equal(await sweep(), 1);
      if (scenario === "budget") {
        const path = join(projectPath(box.dir, "demo"), "project.json");
        const config = readConfig(box.dir, "demo");
        config.autonomy.coordinatorTurns = 1;
        writeFileSync(path, JSON.stringify(config));
      }
      if (scenario === "ui") configure(box, { command: node("process.exit(0)") });
      const file =
        scenario === "conflict" ? "out.txt" : scenario === "rejected" ? "app.test.tsx" : "app.tsx";
      box.setResult((scenario === "rejected" ? "@casm invalid\n" : "") + READY);
      const { thread } = await newThread(
        box.dir,
        { ...box.env, ...IDENTITY, FAKE_WRITE: file },
        { project: "demo", agent: "codex", brief: "書いて", origin: "human", mode: "worktree" },
      );
      await settle(box.dir);
      if (scenario === "conflict") {
        writeFileSync(join(box.repo, file), "other change");
        git(box.repo, "add", file);
        git(box.repo, "commit", "-m", "other change");
      }
      box.setResult(READY);
      if (scenario === "ui") {
        await sweep();
        await finished(box, thread);
      }
      const attempts = scenario === "budget" || scenario === "rejected" ? 1 : 2;
      for (let n = 1; n <= attempts; n++) {
        if (threadView(box.dir, "demo", thread).turns === n) assert.equal(await sweep(), 1);
        const view = threadView(box.dir, "demo", thread);
        assert.equal(view.autonomousWakes, n);
        const coord = threadView(box.dir, "demo", "coord");
        assert.equal(coord.turns, 1);
        assert.deepEqual(coord.undelivered, []);
        const prompt = box.logs().at(-1)!.args.at(-1)!;
        assert.match(prompt, /自動確認で差し戻し/);
        assert.match(
          prompt,
          scenario === "conflict"
            ? /衝突: out.txt/
            : scenario === "rejected"
              ? /指示行の拒否: not JSON/
              : /ラスタ画像/,
        );
      }
      // Only the worker can emit READY. A coordinator emitting it generates a new rejection.
      box.setResult("ok");
      assert.equal(await sweep(), 1);
      assert.equal(threadView(box.dir, "demo", "coord").turns, 2);
      const prompt = box.logs().at(-1)!.args.at(-1)!;
      assert.match(prompt, /が review_ready になった/);
      if (scenario === "rejected") assert.doesNotMatch(prompt, /自動差し戻しを停止/);
      else assert.match(prompt, /自動差し戻しを停止/);
      assert.equal(await sweep(), 0);
    } finally {
      box.cleanup();
    }
  });
}

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("capture mode rejects invalid settings and agent sessions even on a terminal", () => {
  const command = ["node", "shot.ts"];
  assert.ok(validVerify({ command, screenshot: true }));
  assert.ok(!validVerify({ command, screenshot: 1 as unknown as boolean }));
  assert.ok(!validVerify({ command: [] }));
  assert.ok(!validVerify({ command: ["bad\0arg"] }));
  assert.ok(!validVerify({ command, timeoutSec: -1 }));
  assert.equal(verifyKey({ command }), JSON.stringify(command));
  assert.notEqual(verifyKey({ command, screenshot: true }), verifyKey({ command }));
  for (const env of [{ CASM_DEPTH: "1" }, { CASM_SELF: "coord" }])
    assert.throws(() => requireHuman(env, human, "project verify"), /terminal/);
});

test("capture mode keeps PNG separate from logs and preserves argv", async () => {
  const command = [
    ...node(`console.error(process.argv[1]); process.stdout.write(Buffer.from('${png}', 'base64'))`),
    "spaces and $literal",
  ];
  const result = await runVerifyCommand({ command, screenshot: true }, process.cwd());
  assert.equal(result.exitCode, 0);
  assert.equal(result.reason, null);
  assert.equal(result.out, "spaces and $literal\n");
  assert.deepEqual(result.image, Buffer.from(png, "base64"));
  const plain = await runVerifyCommand({ command: node("console.log('log')") }, process.cwd());
  assert.equal(plain.out, "log\n");
  assert.equal(plain.image, undefined);
});

test("capture mode rejects invalid, oversized and unsuccessful output", async () => {
  for (const code of [
    "console.log('not a png')",
    `process.stdout.write(Buffer.from('${png}', 'base64')); console.log('extra')`,
    `process.stdout.write(Buffer.from('${png}', 'base64').subarray(0, 8))`,
    "process.stdout.write(Buffer.alloc(8 * 1024 * 1024 + 1))",
    `process.stdout.write(Buffer.from('${png}', 'base64')); process.exitCode = 1`,
  ]) {
    const result = await runVerifyCommand({ command: node(code), screenshot: true }, process.cwd());
    assert.equal(result.image, undefined);
    assert.ok(result.reason || result.exitCode === 1);
  }
});

test("capture mode stores a hub receipt and the exact bytes under the thread", () => {
  const dir = mkdtempSync(join(tmpdir(), "casm-shelf-"));
  try {
    mkdirSync(join(dir, "projects", "demo"), { mode: 0o700, recursive: true });
    const started: Event = {
      v: 1,
      seq: 42,
      at: new Date().toISOString(),
      kind: "verify.started",
      origin: "hub",
      about: "t-12345678",
      commit: "fixture",
    };
    const data = Buffer.from(png, "base64");
    const image = putVerifyScreenshot(dir, "demo", started, data);
    assert.equal(image.path, "t-12345678/verify-42.png");
    assert.equal(image.origin, "hub");
    assert.equal(image.commit, started.commit);
    assert.deepEqual(shelfBytes(dir, "demo", String(image.path)), data);
    assert.throws(() => putVerifyScreenshot(dir, "demo", { ...started, about: "../" }, data));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture mode reserves the screenshot before and after the hub writes it", () => {
  const dir = mkdtempSync(join(tmpdir(), "casm-shelf-"));
  try {
    mkdirSync(join(dir, "projects", "demo"), { mode: 0o700, recursive: true });
    const thread = "t-12345678";
    const record = {
      mode: "worktree",
      project: { name: "demo", thread },
      worktree: { repo: process.cwd(), branch: "HEAD" },
    } as SessionRecord;
    const put = (path: string) => putFromBranch(dir, record, path, "package.json", false);
    const reject = () => {
      for (const path of [
        "verify-42.png",
        "VeRiFy-42.PnG",
        "VERIFY-42.PNG/child",
        "verify-00042.png",
      ])
        assert.equal(put(path), "reserved verify screenshot path", path);
      for (const path of [
        "./verify-42.png",
        "tmp/../verify-42.png",
        "/verify-42.png",
        "tmp\\..\\verify-42.png",
        "verify-42.png//child",
      ])
        assert.equal(put(path), "bad path", path);
    };
    reject();
    assert.equal(shelfBytes(dir, "demo", thread + "/verify-42.png"), null);
    const data = Buffer.from(png, "base64");
    putVerifyScreenshot(
      dir,
      "demo",
      { v: 1, seq: 42, at: "", kind: "verify.started", origin: "hub", about: thread },
      data,
    );
    reject();
    const expected = git(".", "show", "HEAD:package.json");
    for (const path of ["summary.json", "verify-result.png", "archive/verify-42.png"]) {
      const result = put(path);
      assert.equal(typeof result, "object", String(result));
      assert.equal(shelfBytes(dir, "demo", thread + "/" + path)?.toString().trim(), expected);
    }
    assert.deepEqual(shelfBytes(dir, "demo", thread + "/verify-42.png"), data);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify can supply the UI image without adding it to the worker branch", async () => {
  const box = projectBox(IDENTITY);
  try {
    const command = [
      ...node(`console.error(process.argv[1]); process.stdout.write(Buffer.from('${png}', 'base64'))`),
      "one argument",
    ];
    const config = setVerify(box.dir, "demo", { command, screenshot: true });
    const thread = await readyThread(box, { FAKE_WRITE: "app.tsx" });
    await runHub(box.dir, box.env, hubOnce);
    const done = await finished(box, thread);
    assert.equal(done.ok, true, String(done.reason));
    assert.equal(done.tail, "one argument\n");
    const path = thread + "/verify-" + done.started + ".png";
    assert.equal(done.screenshot, path);
    assert.deepEqual(shelfBytes(box.dir, "demo", path), Buffer.from(png, "base64"));
    await runHub(box.dir, box.env, { ...hubOnce, maxConcurrent: 0 });
    const events = readEvents(box.dir, "demo");
    const image = events.find((e) => e.kind === "file.put" && e.path === path)!;
    assert.equal(image.origin, "hub");
    assert.ok(image.seq < done.seq);
    assert.ok(verifiedFor(events, thread, String(image.commit), config));
    assert.ok(!verifiedFor(events, thread, String(image.commit), { ...config, verify: { command } }));
    assert.ok(events.some((e) => e.kind === "report" && e.about === thread && !e.reviewIssue));
    assert.ok(!events.some((e) => e.reviewReturn));
  } finally {
    box.cleanup();
  }
});

for (const code of [
  "console.log('not a screenshot')",
  "process.stdout.write(Buffer.alloc(8 * 1024 * 1024 + 1))",
  `process.stdout.write(Buffer.from('${png}', 'base64')); process.exitCode = 1`,
]) {
  test("failed or invalid capture never reaches the shelf: " + code.slice(0, 36), async () => {
    const box = projectBox();
    try {
      configure(box, { command: node(code), screenshot: "true" });
      assert.equal(verifyConfig(readConfig(box.dir, "demo")), null);
      setVerify(box.dir, "demo", { command: node(code), screenshot: true });
      const thread = await readyThread(box);
      await runHub(box.dir, box.env, hubOnce);
      assert.equal((await finished(box, thread)).ok, false);
      assert.ok(!readEvents(box.dir, "demo").some((e) => e.kind === "file.put"));
    } finally {
      box.cleanup();
    }
  });
}

test("a UI change with a raster image put in the same turn passes review", async () => {
  const box = projectBox(IDENTITY);
  try {
    writeFileSync(
      join(box.repo, "shot.gif"),
      Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"),
    );
    git(box.repo, "add", "shot.gif");
    git(box.repo, "commit", "-m", "image fixture");
    box.setResult('@casm {"kind":"file.put","path":"shot.gif","from":"shot.gif"}\n' + READY);
    const { thread } = await newThread(
      box.dir,
      { ...box.env, FAKE_WRITE: "app.tsx" },
      { project: "demo", agent: "codex", brief: "書いて", origin: "human", mode: "worktree" },
    );
    await settle(box.dir);
    await runHub(box.dir, box.env, hubOnce);
    const events = readEvents(box.dir, "demo");
    assert.ok(events.some((e) => e.kind === "file.put" && e.thread === thread));
    const report = events.find((e) => e.kind === "report" && e.about === thread);
    assert.equal(report?.state, "review_ready");
    assert.equal(report.reviewIssue, undefined);
    assert.ok(!events.some((e) => e.reviewReturn));
  } finally {
    box.cleanup();
  }
});

test("a deferred capture asks for approval without asking the worker to shoot again", async () => {
  const box = projectBox(IDENTITY);
  try {
    setVerify(box.dir, "demo", { command: node("process.exit(1)"), screenshot: true });
    const thread = await readyThread(box, { FAKE_WRITE: "app.css", CASM_PROJECT_TAINTED: "1" });
    await runHub(box.dir, box.env, { ...hubOnce, maxConcurrent: 0 });
    const events = readEvents(box.dir, "demo");
    assert.equal(verifyOf(events, thread)?.state, "skipped");
    assert.ok(!events.some((e) => e.reviewReturn || e.kind === "verify.started"));
    const report = events.find((e) => e.kind === "report" && e.about === thread);
    assert.match(String(report?.reviewIssue), /承認/);
  } finally {
    box.cleanup();
  }
});

for (const late of [false, true])
  test(`the coordinator reads a card answer given ${late ? "after" : "before"} the thread ends`, async (t) => {
    const box = projectBox(IDENTITY);
    t.after(box.cleanup);
    const sweep = async () => {
      const { woke } = await runHub(box.dir, box.env, hubOnce);
      await settle(box.dir);
      return woke;
    };
    const prompt = () => box.logs().at(-1)!.args.at(-1)!;
    box.setResult("ok");
    say(box.dir, "demo", "開始", {}, human, false);
    await sweep();
    const ask = {
      kind: "ask",
      question: "どちらで進めますか",
      options: [
        { label: "A", consequence: "a" },
        { label: "B", consequence: "b" },
      ],
      recommended: 0,
    };
    box.setResult(`@casm ${JSON.stringify(ask)}\n${READY}`);
    const { thread } = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "codex",
      brief: "調べて",
      origin: "human",
      mode: "read-only",
    });
    await settle(box.dir);
    box.setResult("ok");
    assert.equal(await sweep(), 1);
    assert.match(prompt(), /が review_ready になった/);
    const { card } = threadView(box.dir, "demo", thread).cards[0]!;
    if (late) {
      close(box.dir, "demo", thread, "discarded", {}, human);
      assert.equal(await sweep(), 1);
      assert.match(prompt(), /次のカードは未回答のまま完了した/);
    }
    answer(box.dir, "demo", card, late ? "2" : "1", {}, human);
    // Not in the digest while its own notice is still on the way.
    assert.doesNotMatch(digest(box.dir, "demo", "test"), /^> 答え:/m);
    // Every sweep here is a new hub, as after a restart.
    assert.equal(await sweep(), 1);
    assert.equal(threadView(box.dir, "demo", thread).state, "done");
    assert.match(prompt(), /^> 質問: どちらで進めますか$/m);
    assert.match(prompt(), late ? /^> 答え: 2\. B — b$/m : /^> 答え: 1\. A — a$/m);
    assert.equal(await sweep(), 0);
    assert.match(digest(box.dir, "demo", "test"), late ? /^> 答え: 2\. B/m : /^> 答え: 1\. A/m);
  });

test("a tainted review with a fake image queues only one return across sweeps", async () => {
  const box = projectBox(IDENTITY);
  try {
    configure(box, { command: node("process.exit(1)") });
    box.setResult('@casm {"kind":"file.put","path":"shot.png","from":"app.css"}\n' + READY);
    const { thread } = await newThread(
      box.dir,
      { ...box.env, FAKE_WRITE: "app.css", CASM_PROJECT_TAINTED: "1" },
      { project: "demo", agent: "codex", brief: "書いて", origin: "human", mode: "worktree" },
    );
    await settle(box.dir);
    for (let n = 0; n < 2; n++) await runHub(box.dir, box.env, { ...hubOnce, maxConcurrent: 0 });
    const events = readEvents(box.dir, "demo");
    assert.equal(verifyOf(events, thread)?.state, "skipped");
    assert.ok(events.some((e) => e.kind === "file.put" && e.thread === thread));
    assert.deepEqual(threadView(box.dir, "demo", "coord").undelivered, []);
    const returns = events.filter((e) => e.reviewReturn);
    assert.equal(returns.length, 1);
    const body = eventBody(returns[0]!, new Map(), new Map());
    assert.equal(body.tainted, true);
    assert.match(body.text, /ラスタ画像/);
  } finally {
    box.cleanup();
  }
});

test("hold prepares the new base before inherited checks and screenshot, including another sweep", async (t) => {
  const { fixture } = await import("./project-delivery-fixture.ts");
  const { append, policyOf, setPolicy } = await import("../src/project/store.ts");
  const { recordHold } = await import("../src/project/hold.ts");
  const w = await fixture(t);
  const config = readConfig(w.dir, "demo");
  setPolicy(
    w.dir,
    "demo",
    { ...policyOf(config), delivery: { mode: "auto" } },
    { assurance: "tty" },
    { ...config, policyRevision: config.policyRevision ?? 0 },
  );
  recordHold(w.dir, "demo", w.thread, true, "画面の確認", { assurance: "tty" });
  append(w.dir, "demo", {
    kind: "post", thread: w.thread, origin: "agent", tainted: true, taintSource: "inherited",
  });
  const base = w.advance("updated");
  const current = setVerify(w.dir, "demo", {
    command: node(`process.stdout.write(Buffer.from('${png}', 'base64'))`),
    screenshot: true,
  });
  const sweep = () => runHub(w.dir, w.env, { ...hubOnce, maxConcurrent: 0 });
  await sweep();
  const result = await finished(w, w.thread);
  const head = w.view().delivery!.head!;
  assert.equal(git(w.tree.path, "rev-parse", head + "^2"), base);
  assert.ok(verifiedFor(w.events(), w.thread, head, current));
  assert.ok(result.screenshot);
  await sweep();
  assert.equal(w.plan().head, head);
  assert.equal(w.events().filter((e) => e.kind === "verify.started").length, 1);
  assert.equal(w.events().some((e) => e.kind === "delivery.approved"), false);
});
