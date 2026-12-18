import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { digest, recordRenew } from "../src/project/coordinator.ts";
import { answer, close, requireHuman, say } from "../src/project/human.ts";
import { eventBody } from "../src/project/body.ts";
import { handleLine } from "../src/project/watch.ts";
import { cardsOf, deriveAll, visible } from "../src/project/derive.ts";
import { runHub } from "../src/project/hub.ts";
import {
  append as appendEvent,
  projectPath,
  readConfig,
  readEvents,
  setCoordinator,
  setVerify,
  validVerify,
} from "../src/project/store.ts";
import type { Event, ProjectConfig } from "../src/project/store.ts";
import { newThread, recordLookup, threadView } from "../src/project/thread.ts";
import {
  putFromBranch,
  putVerifyScene,
  putVerifyScreenshot,
  shelfBytes,
  stageAttachment,
} from "../src/project/files.ts";
import { findRecord, saveRecord, type SessionRecord } from "../src/state.ts";
import {
  readScenes,
  runVerifyCommand,
  verifiedFor,
  verifyConfig,
  verifyKey,
  verifyOf,
} from "../src/project/verify.ts";
import { createWorktree, snapshot } from "../src/worktree.ts";
import { reviewEvents, reviewHook } from "../src/project/review-hook.ts";
import type { ThreadView } from "../src/project/types.ts";
import { git, parentRecord, repo } from "./helpers.ts";
import { human, hubOnce, projectBox, settle } from "./project-helpers.ts";

const IDENTITY = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
Object.assign(process.env, IDENTITY);
const REPLY = '@casm {"kind":"reply","text":"了解"}';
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

test("a branch that moves during the check is recorded with a reason and checked again once", async () => {
  const box = projectBox(IDENTITY);
  const scratch = mkdtempSync(join(tmpdir(), "casm-moved-"));
  try {
    const marker = join(scratch, "moved");
    // The first run commits in its worktree and exits 0; later runs only pass.
    configure(box, {
      command: node(
        `const fs = require('node:fs');
        if (!fs.existsSync(${JSON.stringify(marker)})) {
          fs.writeFileSync(${JSON.stringify(marker)}, '');
          require('node:child_process').execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'moved']);
        }`,
      ),
    });
    const thread = await readyThread(box);
    const nth = async (n: number): Promise<Event> => {
      for (let i = 0; i < 300; i++) {
        const done = readEvents(box.dir, "demo").filter(
          (e) => e.kind === "verify.finished" && e.about === thread,
        );
        if (done.length >= n) return done[n - 1]!;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("verify did not finish");
    };
    await runHub(box.dir, box.env, hubOnce);
    const first = await nth(1);
    const all = readEvents(box.dir, "demo");
    const started = all.find((e) => e.seq === first.started)!;
    assert.equal(first.ok, false);
    assert.equal(first.exitCode, 0);
    assert.equal(typeof first.movedTo, "string");
    assert.notEqual(first.movedTo, started.commit);
    assert.equal(first.screenshot, undefined);
    const from = String(started.commit).slice(0, 7);
    const to = String(first.movedTo).slice(0, 7);
    assert.match(String(first.reason), new RegExp(`開始 ${from} → 終了 ${to}`));
    const list = deriveAll(all, recordLookup(box.dir));
    const views = new Map(list.map((v) => [v.thread, v]));
    const body = eventBody(first, cardsOf(visible(all)), views, all);
    assert.match(
      body.text,
      new RegExp(`失敗（exit 0、検査中に作業ブランチが更新されました（開始 ${from} → 終了 ${to}）`),
    );
    // The next sweep checks the new head through the usual start.
    await runHub(box.dir, box.env, hubOnce);
    const second = await nth(2);
    assert.equal(second.ok, true);
    const events = readEvents(box.dir, "demo");
    assert.equal(events.find((e) => e.seq === second.started)!.commit, first.movedTo);
    assert.equal(verifyOf(events, thread)!.state, "passed");
    // No third run on the same head, and the moved result never spent an automatic return.
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const latest = readEvents(box.dir, "demo");
    assert.equal(latest.filter((e) => e.kind === "verify.started").length, 2);
    assert.ok(!latest.some((e) => e.reviewReturn === true));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    box.cleanup();
  }
});

test("a moved check left as the latest result goes to the coordinator, not back to the worker", () => {
  const head = "a".repeat(40);
  const events = [
    // verifyKey of a plain command is the JSON of its argument vector.
    { seq: 1, kind: "verify.started", about: "w", commit: head, commandKey: '["k"]' },
    {
      seq: 2,
      kind: "verify.finished",
      about: "w",
      started: 1,
      ok: false,
      exitCode: 0,
      reason: "検査中に作業枝が進みました（開始 aaaaaaa → 終了 bbbbbbb）",
      movedTo: "b".repeat(40),
    },
  ] as unknown as Event[];
  const config = { verify: { command: ["k"] } } as unknown as ProjectConfig;
  const decision = reviewHook(
    "",
    "demo",
    config,
    events,
    { thread: "w", casmId: "c", turns: 1 } as unknown as ThreadView,
    { head, removed: false, error: null } as never,
    {},
  );
  assert.deepEqual(decision, {
    kind: "escalate",
    reason: "検査中に作業枝が進みました（開始 aaaaaaa → 終了 bbbbbbb）",
  });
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
    assert.equal(
      readEvents(box.dir, "demo").some((e) => e.kind === "verify.changed"),
      false,
    );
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
      box.setResult(REPLY);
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

for (const prefix of ["casm", "pedum"])
  test("a review return prepares a local conflict only for the checked snapshot on " + prefix, (t) =>
    checkReviewConflict(t, prefix),
  );

for (const mode of ["read-only", "worktree"] as const)
  test("agy fallback reports a conflict without expanding it, stored mode=" + mode, (t) =>
    checkReviewConflict(t, "casm", mode),
  );

function checkReviewConflict(t: TestContext, prefix: string, fallback?: "read-only" | "worktree") {
  const root = mkdtempSync(join(tmpdir(), "casm-conflict-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = repo(root);
  const branch = git(main, "branch", "--show-current");
  const handle = parentRecord(root, null);
  const record = findRecord(root, handle);
  assert.ok(record);
  const { casmId } = record;
  const tree = createWorktree(root, main, casmId, process.env);
  if (prefix === "pedum") {
    tree.branch = "pedum/" + casmId.slice(0, 8);
    git(tree.path, "branch", "-m", tree.branch);
  }
  record.mode = "worktree";
  record.write = true;
  record.cwd = tree.path;
  record.worktree = tree;
  const file = join(tree.path, "README");
  writeFileSync(file, "worker\n");
  snapshot(record, process.env);
  writeFileSync(join(main, "README"), "main\n");
  git(main, "commit", "-am", "advance");
  const config = { defaultBranch: branch, autonomy: { coordinatorTurns: 2 } } as ProjectConfig;
  const view = { thread: "t", casmId, handle, autonomousWakes: 0 } as ThreadView;
  const check = () => reviewHook(root, "demo", config, [], view, tree, process.env);
  let decision = check();
  assert.equal(decision.kind, "return");
  const report = { kind: "report", origin: "hub" } as const;
  if (fallback) {
    saveRecord(root, {
      ...record,
      agent: "agy",
      project: { name: "demo", role: "thread", thread: "t" },
      mode: fallback,
      write: false,
      agyReadOnlyFallback: true,
    });
    const current = recordLookup(root)(casmId);
    assert.equal(current?.mode, "worktree");
    assert.equal(current?.write, false);
    const result = reviewEvents(decision, report, [], view, config, current, process.env);
    assert.deepEqual(result.map((e) => e.kind), ["report"]);
    assert.equal(result[0]?.conflictDeferred, true);
    const reason = String(result[0]?.reviewIssue);
    assert.match(reason, /読み取り専用のため、.*衝突を自動で展開しませんでした/);
    assert.match(reason, /書き込める担当に衝突の解消を依頼/);
    snapshot(current!, process.env);
    assert.equal(git(tree.path, "status", "--porcelain"), "");
    assert.equal(git(tree.path, "rev-parse", "HEAD"), tree.head);
    const merge = git(tree.path, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD");
    assert.equal(existsSync(merge), false);
    return;
  }
  const finalize = (overrides: Partial<ThreadView> = {}, events: Event[] = []) =>
    reviewEvents(decision, report, events, { ...view, ...overrides }, config, record, process.env);
  for (const overrides of [{ directTainted: true }, { tainted: true }, { autonomousWakes: 2 }])
    assert.equal(finalize(overrides)[0]?.kind, "report");
  const receipt = { v: 1, seq: 1, at: "", origin: "hub" } as const;
  const approval: Event = { ...receipt, kind: "delivery.approved", thread: "t" };
  assert.equal(finalize({}, [approval])[0]?.kind, "report");
  const running: Event = { ...receipt, kind: "verify.started", about: "t" };
  assert.equal(finalize({}, [running])[0]?.kind, "report");
  git(main, "commit", "--allow-empty", "-m", "advance again");
  const base = git(main, "rev-parse", "HEAD");
  assert.equal(finalize()[0]?.kind, "report");
  decision = check();
  git(tree.path, "commit", "--allow-empty", "-m", "concurrent work");
  assert.equal(finalize()[0]?.kind, "report");
  const head = git(tree.path, "rev-parse", "HEAD");
  tree.head = head;
  assert.equal(finalize()[0]?.kind, "report");
  decision = check();
  writeFileSync(file, "local edit\n");
  assert.equal(finalize()[0]?.kind, "report");
  assert.equal(readFileSync(file, "utf8"), "local edit\n");
  writeFileSync(file, "worker\n");
  const ordinary: Event = { ...receipt, kind: "message", thread: "t", reviewReturn: true };
  const oldConflict: Event[] = [
    { ...receipt, kind: "delivery.progress", thread: "t", stage: "conflict" },
    { ...ordinary, seq: 2 },
  ];
  const both = [...oldConflict, { ...ordinary, seq: 3, reviewConflict: true }];
  const stopped = String(finalize({}, both)[0]?.reviewIssue);
  assert.match(stopped, /衝突の自動展開は2回.*停止理由と取り込み先との差分/);
  assert.doesNotMatch(stopped, /git merge を頼まず/);
  const verifyFailure = { kind: "return", reason: "verify 失敗" } as const;
  const retry = (events: Event[]) =>
    reviewEvents(verifyFailure, report, events, view, config, record, process.env)[0]!;
  assert.equal(retry(both).kind, "message");
  const failures = [ordinary, { ...ordinary, seq: 2 }];
  assert.match(String(retry(failures).reviewIssue), /通常の自動差し戻しは2回/);
  const verify = { command: ["false"] };
  const checked = { ...config, verify };
  const history: Event[] = [
    ...failures,
    { ...running, seq: 3, commit: head, commandKey: verifyKey(verify) },
    { ...receipt, seq: 4, kind: "verify.finished", about: "t", started: 3, ok: false, exitCode: 1 },
  ];
  const review = (events: Event[], turns: number) => {
    const current = { ...view, turns };
    const result = reviewHook(root, "demo", checked, events, current, tree, process.env);
    return reviewEvents(result, report, events, current, checked, record, process.env);
  };
  const [repeated] = review([...history, { ...ordinary, seq: 5, verifySeq: 4 }], 2);
  assert.match(String(repeated?.reviewIssue), /同じ検査結果.*\n[\s\S]*衝突/);
  assert.equal(repeated?.conflictDeferred, true);
  assert.equal(repeated?.verifyOnly, undefined);
  const expanded = review(history, 1);
  assert.deepEqual(
    expanded.map((e) => e.stage ?? e.kind),
    ["conflict", "message"],
  );
  assert.equal(expanded[1]?.reviewConflict, true);
  assert.equal(expanded[1]?.verifySeq, 4);
  assert.equal(git(tree.path, "rev-parse", "HEAD"), head);
  assert.equal(git(tree.path, "rev-parse", "MERGE_HEAD"), base);
  assert.match(readFileSync(file, "utf8"), /<<<<<<< HEAD/);
  assert.equal(finalize()[0]?.kind, "report");
  writeFileSync(file, "resolved\n");
  snapshot(record, process.env);
  assert.equal(tree.error, null);
  assert.equal(git(tree.path, "show", "-s", "--format=%P"), head + " " + base);
  assert.equal(git(main, "rev-parse", "HEAD"), base);
  assert.equal(check().kind, "pass");
}

for (const scenario of ["ui", "conflict", "rejected", "budget"] as const) {
  test(`review hook returns work without waking coordinator: ${scenario}`, async () => {
    const box = projectBox(IDENTITY);
    try {
      box.setResult(REPLY);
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
      const attempts = scenario === "ui" ? 2 : 1;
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
      if (scenario === "conflict") {
        assert.match(box.logs().at(-1)!.args.at(-1)!, /衝突を worktree に展開/);
        assert.match(box.logs().at(-1)!.args.at(-1)!, /統合コミットは hub/);
        const events = readEvents(box.dir, "demo");
        assert.ok(events.some((e) => e.thread === thread && e.stage === "conflict"));
        assert.ok(!events.some((e) => e.kind === "delivery.approved"));
        return;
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
    ...node(
      `console.error(process.argv[1]); process.stdout.write(Buffer.from('${png}', 'base64'))`,
    ),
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
    // A repository of its own keeps the test independent of the working directory.
    const source = repo(dir);
    writeFileSync(join(source, "package.json"), '{"name":"demo"}\n');
    git(source, "add", "package.json");
    git(source, "commit", "--quiet", "-m", "package");
    const record = {
      mode: "worktree",
      project: { name: "demo", thread },
      worktree: { repo: source, branch: "HEAD" },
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
    const expected = git(source, "show", "HEAD:package.json");
    for (const path of ["summary.json", "verify-result.png", "archive/verify-42.png"]) {
      const result = put(path);
      assert.equal(typeof result, "object", String(result));
      assert.equal(
        shelfBytes(dir, "demo", thread + "/" + path)
          ?.toString()
          .trim(),
        expected,
      );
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
      ...node(
        `console.error(process.argv[1]); process.stdout.write(Buffer.from('${png}', 'base64'))`,
      ),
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
    assert.ok(
      !verifiedFor(events, thread, String(image.commit), { ...config, verify: { command } }),
    );
    assert.ok(events.some((e) => e.kind === "report" && e.about === thread && !e.reviewIssue));
    assert.ok(!events.some((e) => e.reviewReturn));
  } finally {
    box.cleanup();
  }
});

// Writes the stdout sheet and, when the hub names a directory, the given files into it.
const sceneCommand = (files: Record<string, string>) =>
  node(
    `const fs = require('node:fs'); const dir = process.env.CASM_VERIFY_SCENES;
     console.error('scenes:' + (dir ? 'set' : 'unset'));
     if (dir) for (const [name, body] of Object.entries(${JSON.stringify(files)}))
       fs.writeFileSync(require('node:path').join(dir, name), body === 'png' ? Buffer.from('${png}', 'base64') : body);
     process.stdout.write(Buffer.from('${png}', 'base64'))`,
  );

test("capture mode reads pictures per scene only from the directory the hub names", async (t) => {
  const scenes = mkdtempSync(join(tmpdir(), "casm-scenes-"));
  t.after(() => rmSync(scenes, { recursive: true, force: true }));
  const inherited = process.env.CASM_VERIFY_SCENES;
  process.env.CASM_VERIFY_SCENES = scenes;
  t.after(() => {
    if (inherited === undefined) delete process.env.CASM_VERIFY_SCENES;
    else process.env.CASM_VERIFY_SCENES = inherited;
  });
  const command = sceneCommand({ "project-create-details.png": "png", "empty-1.png": "png" });
  // The hub's own environment never names the directory for the command.
  const plain = await runVerifyCommand({ command, screenshot: true }, process.cwd());
  assert.equal(plain.out, "scenes:unset\n");
  assert.deepEqual(plain.scenes, []);
  const preview = await runVerifyCommand({ command }, process.cwd(), undefined, { scenes });
  assert.match(preview.out, /^scenes:unset\n/);
  const result = await runVerifyCommand({ command, screenshot: true }, process.cwd(), undefined, {
    scenes,
  });
  assert.equal(result.reason, null);
  assert.deepEqual(result.image, Buffer.from(png, "base64"));
  assert.deepEqual(
    result.scenes.map((s) => [s.scene, s.data.equals(Buffer.from(png, "base64"))]),
    [
      ["empty-1", true],
      ["project-create-details", true],
    ],
  );
});

test("capture mode fails a check whose scene directory holds anything but pictures", async (t) => {
  const cases: [string, (dir: string) => void, RegExp][] = [
    ["bad name", (d) => writeFileSync(join(d, "Upper.png"), Buffer.from(png, "base64")), /名前/],
    ["not png", (d) => writeFileSync(join(d, "a.png"), "text"), /1 枚の PNG/],
    ["directory", (d) => mkdirSync(join(d, "a.png")), /通常のファイル/],
    ["link", (d) => symlinkSync(join(d, "..", "elsewhere.png"), join(d, "a.png")), /読めません/],
    [
      "too many",
      (d) => {
        for (const n of [1, 2, 3, 4, 5])
          writeFileSync(join(d, `s${n}.png`), Buffer.from(png, "base64"));
      },
      /4 枚まで/,
    ],
    [
      "too large",
      (d) => {
        writeFileSync(join(d, "s1.png"), Buffer.alloc(8 * 1024 * 1024 + 1));
      },
      /大きすぎます/,
    ],
    [
      "too large together",
      (d) => {
        // Each is a framed PNG of 6 MiB (a large ancillary chunk after IHDR), within 8 MiB alone.
        const small = Buffer.from(png, "base64");
        const filler = Buffer.alloc(12 + 6 * 1024 * 1024 - small.length);
        filler.writeUInt32BE(filler.length - 12, 0);
        filler.write("zzZz", 4, "latin1");
        const big = Buffer.concat([small.subarray(0, 33), filler, small.subarray(33)]);
        for (const n of [1, 2, 3]) writeFileSync(join(d, `s${n}.png`), big);
        assert.ok(!(readScenes(d) as string).includes("s1.png"));
      },
      /大きすぎます: "s3\.png"/,
    ],
  ];
  for (const [label, fill, reason] of cases) {
    const root = mkdtempSync(join(tmpdir(), "casm-scenes-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scenes = join(root, "scenes");
    mkdirSync(scenes);
    writeFileSync(join(root, "elsewhere.png"), Buffer.from(png, "base64"));
    fill(scenes);
    assert.match(String(readScenes(scenes)), reason, label);
    const result = await runVerifyCommand(
      { command: sceneCommand({}), screenshot: true },
      process.cwd(),
      undefined,
      { scenes },
    );
    assert.equal(result.image, undefined, label);
    assert.deepEqual(result.scenes, [], label);
    assert.match(String(result.reason), reason, label);
  }
});

test("capture mode reserves pictures per scene from file.put", () => {
  const dir = mkdtempSync(join(tmpdir(), "casm-shelf-"));
  try {
    mkdirSync(join(dir, "projects", "demo"), { mode: 0o700, recursive: true });
    const thread = "t-12345678";
    const source = repo(dir);
    writeFileSync(join(source, "package.json"), '{"name":"demo"}\n');
    git(source, "add", "package.json");
    git(source, "commit", "--quiet", "-m", "package");
    const record = {
      mode: "worktree",
      project: { name: "demo", thread },
      worktree: { repo: source, branch: "HEAD" },
    } as SessionRecord;
    const put = (path: string) => putFromBranch(dir, record, path, "package.json", false);
    const data = Buffer.from(png, "base64");
    const started: Event = {
      v: 1,
      seq: 42,
      at: "",
      kind: "verify.started",
      origin: "hub",
      about: thread,
      commit: "c",
    };
    const scene = putVerifyScene(dir, "demo", started, "project-create-empty", data);
    assert.equal(scene.path, thread + "/verify-42-project-create-empty.png");
    assert.equal(scene.started, 42);
    assert.equal(scene.scene, "project-create-empty");
    assert.throws(() => putVerifyScene(dir, "demo", started, "../x", data));
    assert.throws(() => putVerifyScene(dir, "demo", started, "a", Buffer.from("text")));
    for (const path of [
      "verify-42-project-create-empty.png",
      "VERIFY-42-Other.PNG",
      "verify-7-x.png/child",
    ])
      assert.equal(put(path), "reserved verify screenshot path", path);
    assert.deepEqual(shelfBytes(dir, "demo", String(scene.path)), data);
    for (const path of ["verify-result.png", "verify-shots/a.png", "my-verify-42-a.png"])
      assert.equal(typeof put(path), "object", path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a passed check keeps its pictures per scene beside the sheet", async () => {
  const box = projectBox(IDENTITY);
  try {
    const command = sceneCommand({
      "project-create-details.png": "png",
      "project-create-empty.png": "png",
    });
    setVerify(box.dir, "demo", { command, screenshot: true });
    const thread = await readyThread(box, { FAKE_WRITE: "app.tsx" });
    await runHub(box.dir, box.env, hubOnce);
    const done = await finished(box, thread);
    assert.equal(done.ok, true, String(done.reason));
    assert.equal(done.tail, "scenes:set\n");
    const sheet = `${thread}/verify-${done.started}.png`;
    const scenes = ["project-create-details", "project-create-empty"].map(
      (scene) => `${thread}/verify-${done.started}-${scene}.png`,
    );
    assert.equal(done.screenshot, sheet);
    assert.deepEqual(done.scenes, scenes);
    for (const path of [sheet, ...scenes])
      assert.deepEqual(shelfBytes(box.dir, "demo", path), Buffer.from(png, "base64"));
    const events = readEvents(box.dir, "demo");
    const puts = events.filter((e) => e.kind === "file.put" && e.started === done.started);
    assert.deepEqual(puts.map((e) => e.path), [...scenes, sheet]);
    // The sheet's receipt is still the one right before the result, as retention expects.
    assert.equal(puts.at(-1)!.seq + 1, done.seq);
    const body = eventBody(done, cardsOf(events), new Map(), events, null).text;
    for (const path of scenes) assert.ok(body.includes("ファイル一覧の場面ごとの画像: " + path), body);
  } finally {
    box.cleanup();
  }
});

test("a scene picture that is not a PNG fails the check and leaves the shelf empty", async () => {
  const box = projectBox(IDENTITY);
  try {
    setVerify(box.dir, "demo", { command: sceneCommand({ "a.png": "text" }), screenshot: true });
    const thread = await readyThread(box, { FAKE_WRITE: "app.tsx" });
    await runHub(box.dir, box.env, hubOnce);
    const done = await finished(box, thread);
    assert.equal(done.ok, false);
    assert.match(String(done.reason), /1 枚の PNG/);
    assert.ok(!readEvents(box.dir, "demo").some((e) => e.kind === "file.put"));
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
    if (late) answer(box.dir, "demo", card, "2", {}, human);
    else
      assert.equal(
        handleLine(box.dir, "demo", `${card} 1`, {}, human),
        `${card} に 1（A）と答えた`,
      );
    // Not in the digest while its own notice is still on the way.
    assert.doesNotMatch(digest(box.dir, "demo", "test").text, /^> 答え:/m);
    // Every sweep here is a new hub, as after a restart.
    assert.equal(await sweep(), 1);
    assert.equal(threadView(box.dir, "demo", thread).state, "done");
    assert.match(prompt(), /^> 質問: どちらで進めますか$/m);
    assert.match(prompt(), late ? /^> 答え: 2\. B — b$/m : /^> 答え: 1\. A — a$/m);
    assert.equal(await sweep(), 0);
    const { text } = digest(box.dir, "demo", "test");
    assert.match(text, late ? /^> 答え: 2\. B/m : /^> 答え: 1\. A/m);
  });

// Every way a coordinator session is replaced re-tells the answered cards, so each must keep the
// taint of what it re-tells: a cloud request made from it still asks the person first.
for (const path of ["manual", "failed", "switch", "compact", "interrupted", "outside-free"])
  test(`a replaced coordinator keeps an answered card's taint: ${path}`, async (t) => {
    const box = projectBox(IDENTITY, { coordinator: "claude", agents: ["codex", "claude-cloud"] });
    t.after(box.cleanup);
    const events = () => readEvents(box.dir, "demo");
    const sweep = async (env = box.env) => {
      await runHub(box.dir, env, hubOnce);
      await settle(box.dir);
    };
    const talk = (text: string, interrupt = false) =>
      say(box.dir, "demo", text, {}, human, false, { interrupt });
    const switchAgent = () => setCoordinator(box.dir, "demo", { agent: "codex" }, "human");
    box.setResult(REPLY);
    talk("開始");
    await sweep();
    const ask = {
      kind: "ask",
      question: "外部の資料の案で進めますか",
      options: [
        { label: "A", consequence: "a" },
        { label: "B", consequence: "b" },
      ],
      recommended: 0,
    };
    box.setResult(`@casm ${JSON.stringify(ask)}\n${READY}`);
    const { thread } = await newThread(
      box.dir,
      path === "outside-free" ? box.env : { ...box.env, CASM_PROJECT_TAINTED: "1" },
      { project: "demo", agent: "codex", brief: "調べて", origin: "human", mode: "read-only" },
    );
    await settle(box.dir);
    const { card } = threadView(box.dir, "demo", thread).cards[0]!;
    answer(box.dir, "demo", card, "1", {}, human);
    box.setResult("ok");
    await sweep();
    await sweep();
    const before = threadView(box.dir, "demo", "coord");
    assert.deepEqual(before.undelivered, []);
    assert.ok(events().some((e) => e.kind === "card.relayed" && e.card === card));

    const request = {
      kind: "thread.new",
      work: "impl",
      routeReason: "テスト",
      agent: "claude-cloud",
      title: "雲",
      brief: "続き",
    };
    const ready = () => box.setResult(`${REPLY}\n@casm ${JSON.stringify(request)}`);
    if (path === "compact") {
      const file = join(projectPath(box.dir, "demo"), "project.json");
      const config = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...config, compact: { turns: 1 } }));
      await sweep();
      ready();
      await sweep();
    } else if (path === "failed") {
      appendEvent(box.dir, "demo", { kind: "coordinator.failed", origin: "hub", reason: "boom" });
      ready();
      talk("続けて");
      await sweep();
    } else if (path === "switch") {
      switchAgent();
      ready();
      talk("続けて");
      await sweep();
    } else if (path === "interrupted") {
      // The new session stops before it has a native id, so its whole prompt is sent again.
      switchAgent();
      talk("続けて");
      await runHub(box.dir, { ...box.env, FAKE_MODE: "hang" }, hubOnce);
      ready();
      talk("先にこちら", true);
      await sweep();
      await sweep();
      assert.equal(events().findLast((e) => e.kind === "coordinator.renewed")!.reason, path);
    } else {
      ready();
      await recordRenew(box.dir, box.env, "demo", { assurance: "tty" });
      await settle(box.dir);
    }
    const after = threadView(box.dir, "demo", "coord");
    assert.notEqual(after.casmId, before.casmId);
    assert.match(recordLookup(box.dir)(after.casmId!)!.prompt, /^> 質問: 外部の資料の案で/m);
    const asked = events().findLast((e) => e.kind === "thread.requested")!;
    assert.equal(asked.casmId, after.casmId);
    if (path === "outside-free") {
      assert.equal(asked.externalContext, undefined);
      return;
    }
    assert.equal(asked.externalContext, true);
    box.setResult("ok");
    await sweep();
    const gate = events().findLast((e) => e.kind === "ask")!;
    assert.equal(gate.origin, "hub");
    assert.equal(gate.about, asked.seq);
    assert.ok(!events().some((e) => e.kind === "thread.created" && e.requestSeq === asked.seq));
  });

test("an answer its failed thread never took wakes a paused coordinator once, and lets it close the thread", async (t) => {
  const box = projectBox(IDENTITY);
  t.after(box.cleanup);
  const events = () => readEvents(box.dir, "demo");
  const sweep = async () => {
    const { woke } = await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    return woke;
  };
  box.setResult("ok");
  say(box.dir, "demo", "開始", {}, human, false);
  await sweep();
  const ask = {
    kind: "ask",
    question: "消しますか",
    options: [
      { label: "A", consequence: "a" },
      { label: "B", consequence: "b" },
    ],
    recommended: 0,
    irreversible: true,
  };
  box.setResult(`@casm ${JSON.stringify(ask)}`);
  const { thread } = await newThread(box.dir, box.env, {
    project: "demo",
    agent: "codex",
    brief: "調べて",
    origin: "human",
    mode: "read-only",
  });
  await settle(box.dir);
  box.setResult("ok");
  await sweep();
  appendEvent(box.dir, "demo", { kind: "coordinator.paused", origin: "hub", thread: "coord" });
  const { card } = threadView(box.dir, "demo", thread).cards[0]!;
  answer(box.dir, "demo", card, "2", {}, human);
  appendEvent(box.dir, "demo", { kind: "thread.failed", origin: "hub", thread, reason: "boom" });
  const closing = { kind: "thread.close", thread, reason: "答えを受け取って引き継ぐ" };
  box.setResult(`@casm ${JSON.stringify(closing)}`);
  assert.equal(await sweep(), 1);
  const prompt = recordLookup(box.dir)(threadView(box.dir, "demo", "coord").casmId!)!.prompt;
  assert.equal(prompt.match(/^> 答え: 2\. B — b$/gm)?.length, 1);
  assert.match(prompt, /失敗していて答えを受け取っていない/);
  const closed = events().find((e) => e.kind === "thread.closed")!;
  assert.deepEqual([closed.thread, closed.from], [thread, "coord"]);
  box.setResult("ok");
  for (let i = 0; i < 3; i++) await sweep();
  const told = events().filter((e) => e.kind === "card.relayed" && e.direct === true);
  assert.equal(told.length, 1);
  assert.equal(
    events().filter((e) => e.kind === "delivered" && (e.seqs as number[]).includes(told[0]!.seq))
      .length,
    1,
  );
  assert.equal(threadView(box.dir, "demo", "coord").state, "idle");
});

// A coordinator stopped before its native id gets its whole prompt again, and by then the notice in
// that prompt may be out of date. This leaves an answered card waiting for a switched coordinator.
async function answeredBeforeSwitch(
  t: TestContext,
  early?: (box: ReturnType<typeof projectBox>) => void,
) {
  const box = projectBox(IDENTITY, { coordinator: "claude" });
  t.after(box.cleanup);
  const events = () => readEvents(box.dir, "demo");
  const coord = () => threadView(box.dir, "demo", "coord");
  const talk = (text: string, interrupt = false, attachments: string[] = []) =>
    say(box.dir, "demo", text, {}, human, false, { interrupt, attachments });
  const untilReplaced = async (env: NodeJS.ProcessEnv, settled: boolean) => {
    const before = coord().casmId;
    for (let n = 0; n < 5 && coord().casmId === before; n++) {
      await runHub(box.dir, env, hubOnce);
      if (settled) await settle(box.dir);
    }
    assert.notEqual(coord().casmId, before);
  };
  box.setResult(REPLY);
  talk("開始");
  await runHub(box.dir, box.env, hubOnce);
  await settle(box.dir);
  early?.(box);
  // No session record: the thread counts as starting, so the hub does not wake it here.
  const thread = "t-0000000b";
  appendEvent(box.dir, "demo", {
    kind: "thread.created",
    origin: "human",
    thread,
    title: "調査",
    casmId: "00000000-0000-4000-8000-00000000000b",
  });
  const asked = appendEvent(box.dir, "demo", {
    kind: "ask",
    origin: "agent",
    thread,
    question: "どちら",
    options: [
      { label: "A", consequence: "a" },
      { label: "B", consequence: "b" },
    ],
    recommended: 0,
    tainted: true,
  });
  const card = `c-${asked.seq}`;
  answer(box.dir, "demo", card, "2", {}, human);
  appendEvent(box.dir, "demo", {
    kind: "message",
    origin: "human",
    from: "human",
    thread,
    replyTo: asked.seq,
    text: "添え書き",
  });
  setCoordinator(box.dir, "demo", { agent: "codex" }, "human");
  return {
    box,
    events,
    coord,
    talk,
    thread,
    card,
    relays: () => events().filter((e) => e.kind === "card.relayed"),
    prompt: () => recordLookup(box.dir)(coord().casmId!)!.prompt,
    // Starts the next session and leaves it hanging before its native id.
    hang: async () => {
      await untilReplaced({ ...box.env, FAKE_MODE: "hang" }, false);
      assert.equal(recordLookup(box.dir)(coord().casmId!)!.nativeId, null);
    },
    resume: () => untilReplaced(box.env, true),
    end: () => appendEvent(box.dir, "demo", { kind: "thread.closed", origin: "human", thread }),
  };
}
const ANSWER = /^> 答え: 2\. B — b$/gm;
const NOTE = /^> 添えられた発言（seq \d+）: 添え書き$/gm;
const LIVE = "スレッドにも hub が届ける";
const ENDED = "完了していて答えを受け取っていない";

for (const [name, ends, times] of [
  ["its thread goes on", false, 1],
  ["its thread ended meanwhile", true, 1],
  ["its thread ended and the coordinator stopped twice", true, 2],
  ["its thread ended after a compaction", true, 1],
] as const)
  test(`a replayed prompt tells an answer once, as it now stands: ${name}`, async (t) => {
    const w = await answeredBeforeSwitch(t);
    const first = w.relays()[0]!.seq;
    const compacts = name.endsWith("compaction");
    const file = join(projectPath(w.box.dir, "demo"), "project.json");
    const config = readFileSync(file, "utf8");
    if (compacts) {
      writeFileSync(file, JSON.stringify({ ...JSON.parse(config), compact: { turns: 1 } }));
      await runHub(w.box.dir, w.box.env, hubOnce);
      await settle(w.box.dir);
    }
    w.talk("切り替え後の相談");
    for (let i = 0; i < times; i++) {
      await w.hang();
      if (compacts) writeFileSync(file, config);
      if (ends && i === 0) w.end();
      w.talk(`割り込み ${i}`, true);
    }
    const told = w.events().findLast((e) => e.kind === "delivered")!;
    assert.ok((told.seqs as number[]).includes(w.relays().at(times === 1 ? 0 : -1)!.seq));
    await w.resume();
    const prompt = w.prompt();
    assert.equal(prompt.match(ANSWER)?.length, 1);
    assert.equal(prompt.match(NOTE)?.length, 1);
    assert.equal(prompt.includes(LIVE), !ends);
    assert.equal(prompt.includes(ENDED), ends);
    // Nothing else in the replayed prompt is lost, nor is the card's taint.
    for (const text of ["切り替え後の相談", "割り込み 0", `割り込み ${times - 1}`])
      assert.equal(prompt.split(text).length, 2, text);
    assert.match(prompt, compacts ? /理由: compact/ : /理由: 調整役の切り替え/);
    const turn = w.events().findLast((e) => e.kind === "turn.finished" && e.thread === "coord")!;
    assert.deepEqual([turn.status, turn.tainted], ["done", true]);
    assert.equal(w.relays().length, ends ? 2 : 1);
    assert.equal(w.relays()[0]!.seq, first);
    const last = w.events().findLast((e) => e.kind === "delivered" && e.thread === "coord")!;
    assert.ok((last.seqs as number[]).includes(w.relays().at(-1)!.seq));
    assert.deepEqual(w.coord().undelivered, []);
    assert.equal((await runHub(w.box.dir, w.box.env, hubOnce)).woke, 0);
  });

for (const [name, marked, times] of [
  ["", true, 1],
  [", stopped twice", true, 2],
  [", in a prompt from before notices were marked", false, 1],
] as const)
  test(`a person's message that looks like a notice survives a replay${name}`, async (t) => {
    const w = await answeredBeforeSwitch(t);
    const { seq } = w.relays()[0]!;
    const pasted = [
      "前の知らせについて",
      "",
      `[seq ${seq}] [casm hub] スレッド ${w.thread}（調査）のカード ${w.card} に人が答えた`,
      "> 本人保持",
    ].join("\n");
    w.talk(pasted);
    for (let i = 0; i < times; i++) {
      await w.hang();
      if (i === 0) w.end();
      w.talk(`割り込み ${i}`, true);
    }
    if (!marked) {
      const file = join(projectPath(w.box.dir, "demo"), "events.jsonl");
      const strip = (key: string, value: unknown) => (key === "relays" ? undefined : value);
      const lines = readFileSync(file, "utf8").trimEnd().split("\n");
      writeFileSync(file, lines.map((l) => JSON.stringify(JSON.parse(l), strip) + "\n").join(""));
    }
    await w.resume();
    const prompt = w.prompt();
    assert.equal(prompt.split(pasted).length, 2);
    assert.equal(prompt.match(ANSWER)?.length, marked ? 1 : 2);
    assert.equal(prompt.match(NOTE)?.length, marked ? 1 : 2);
    // Where the old text has to stay, the current state is the last word.
    assert.equal(prompt.includes(LIVE), !marked);
    assert.ok(prompt.lastIndexOf(ENDED) > prompt.lastIndexOf(LIVE));
    assert.deepEqual(w.coord().undelivered, []);
    assert.equal((await runHub(w.box.dir, w.box.env, hubOnce)).woke, 0);
  });

for (const ends of [false, true])
  test(`a notice the attachment limit leaves out of a replay comes once, later (${ends ? "ended" : "live"} thread)`, async (t) => {
    const attach = (box: ReturnType<typeof projectBox>, count: number) =>
      Array.from(
        { length: count },
        (_, i) =>
          stageAttachment(box.dir, "demo", `${count}-${i}.txt`, Buffer.from(`${count}${i}`)).id,
      );
    const w = await answeredBeforeSwitch(t, (box) => {
      say(box.dir, "demo", "先の資料", {}, human, false, { attachments: attach(box, 1) });
    });
    await w.hang();
    assert.equal(w.prompt().match(ANSWER)?.length, 1);
    if (ends) w.end();
    w.talk("割り込みの資料", true, attach(w.box, 4));
    await w.resume();
    // Only the interrupting message fits this turn. The old notice goes, and no new one is claimed.
    assert.equal(w.prompt().match(ANSWER), null);
    assert.match(w.prompt(), /割り込みの資料/);
    const relay = w.relays().at(-1)!.seq;
    assert.ok(w.coord().undelivered.some((e) => e.seq === relay));
    assert.equal((await runHub(w.box.dir, w.box.env, hubOnce)).woke, 1);
    await settle(w.box.dir);
    assert.equal(w.prompt().match(ANSWER)?.length, 1);
    assert.equal(w.prompt().includes(ENDED), ends);
    assert.deepEqual(w.coord().undelivered, []);
    assert.equal((await runHub(w.box.dir, w.box.env, hubOnce)).woke, 0);
  });

test("the hub restores a notice cut off after the answer, once, through the ledger file", async (t) => {
  const box = projectBox(IDENTITY);
  t.after(box.cleanup);
  box.setResult("ok");
  say(box.dir, "demo", "開始", {}, human, false);
  await runHub(box.dir, box.env, hubOnce);
  await settle(box.dir);
  const thread = "t-0000000a";
  appendEvent(box.dir, "demo", { kind: "thread.created", origin: "human", thread, title: "t" });
  const asked = appendEvent(box.dir, "demo", {
    kind: "ask",
    origin: "agent",
    thread,
    question: "どちら",
    options: [
      { label: "A", consequence: "a" },
      { label: "B", consequence: "b" },
    ],
    recommended: 0,
    irreversible: false,
  });
  close(box.dir, "demo", thread, "discarded", {}, human);
  while ((await runHub(box.dir, box.env, hubOnce)).woke) await settle(box.dir);
  const card = `c-${asked.seq}`;
  answer(box.dir, "demo", card, "2", {}, human);
  const [answered, notice] = readEvents(box.dir, "demo").slice(-2);
  assert.deepEqual(
    [answered!.kind, answered!.origin, answered!.assurance, answered!.option, answered!.label],
    ["card.answered", "human", "tty", 2, "B"],
  );
  assert.match(answered!.cardSha256 as string, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    [notice!.kind, notice!.thread, notice!.about, notice!.card, notice!.direct],
    ["card.relayed", "coord", thread, card, true],
  );
  assert.throws(() => answer(box.dir, "demo", card, "1", {}, human), { exitCode: 2 });
  // As a stop in the middle of the write leaves it: the answer whole, the notice half written.
  const file = join(projectPath(box.dir, "demo"), "events.jsonl");
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  assert.match(lines.at(-1)!, /card\.relayed/);
  writeFileSync(file, [...lines.slice(0, -1), lines.at(-1)!.slice(0, 40)].join("\n"));
  assert.equal(readEvents(box.dir, "demo").at(-1)!.kind, "card.answered");
  assert.equal((await runHub(box.dir, box.env, hubOnce)).woke, 1);
  await settle(box.dir);
  assert.match(box.logs().at(-1)!.args.at(-1)!, /^> 答え: 2\. B — b$/m);
  assert.equal((await runHub(box.dir, box.env, hubOnce)).woke, 0);
  const relays = readEvents(box.dir, "demo").filter((e) => e.kind === "card.relayed");
  assert.deepEqual(
    relays.map((e) => [e.card, e.direct]),
    [[card, true]],
  );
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

test("hold keeps inherited checks and screenshot on the worker head across base advances", async (t) => {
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
    kind: "post",
    thread: w.thread,
    origin: "agent",
    tainted: true,
    taintSource: "inherited",
  });
  const head = w.tree.head!;
  const base = w.advance("updated");
  const current = setVerify(w.dir, "demo", {
    command: node(`process.stdout.write(Buffer.from('${png}', 'base64'))`),
    screenshot: true,
  });
  const sweep = () => runHub(w.dir, w.env, { ...hubOnce, maxConcurrent: 0 });
  await sweep();
  const result = await finished(w, w.thread);
  assert.equal(git(w.tree.path, "rev-parse", "origin/trunk"), base);
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), head);
  assert.equal(w.view().delivery!.head, head);
  assert.ok(verifiedFor(w.events(), w.thread, head, current));
  assert.ok(result.screenshot);
  const image = w.events().find((e) => e.kind === "file.put" && e.path === result.screenshot);
  assert.equal(image?.commit, head);
  w.advance("another-update");
  await sweep();
  assert.equal(w.plan().head, head);
  assert.equal(git(w.tree.path, "rev-parse", "HEAD"), head);
  assert.equal(w.events().filter((e) => e.kind === "verify.started").length, 1);
  assert.equal(
    w.events().some((e) => e.kind === "delivery.approved"),
    false,
  );
});
