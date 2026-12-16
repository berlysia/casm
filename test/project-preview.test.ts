import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { processStart, readRecord } from "../src/state.ts";
import { eventBody } from "../src/project/body.ts";
import { filesOf, putFromBranch, putPreview, reviewImages, shelfBytes } from "../src/project/files.ts";
import { runHub } from "../src/project/hub.ts";
import { ingestTurn } from "../src/project/ingest.ts";
import { startPreviews } from "../src/project/preview.ts";
import { read } from "../src/project/protocol.ts";
import { HOST_CHECK_WAIT } from "../src/project/host-check.ts";
import {
  append,
  initProject,
  readConfig,
  readEvents,
  setVerify,
  validVerify,
} from "../src/project/store.ts";
import { newThread, threadView } from "../src/project/thread.ts";
import { verifiedFor, verifyKey, verifyOf } from "../src/project/verify.ts";
import { hubOnce, projectBox, settle } from "./project-helpers.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const request = '@casm {"kind":"preview.request"}';
const wait = '@casm {"kind":"state","state":"blocked","waitFor":"hub","reason":"撮影待ち"}';
const verify = {
  command: [process.execPath, "-e", `
    if (!process.cwd().includes("preview-") || !require("fs").existsSync("app.css")) process.exit(2);
    const fs = require("fs"), path = require("path");
    const state = fs.realpathSync(process.env.XDG_STATE_HOME);
    if (fs.realpathSync(process.cwd()).startsWith(state + path.sep)) process.exit(3);
    process.stdout.write(Buffer.from("${png}", "base64"))`],
  screenshot: true, preview: true,
};
async function setup(t: TestContext, config = verify, extra = {}) {
  const box = projectBox({
    GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com",
  });
  t.after(box.cleanup);
  setVerify(box.dir, "demo", config);
  box.setResult([request, request, wait].join("\n"));
  const { thread } = await newThread(box.dir, { ...box.env, FAKE_WRITE: "app.css", ...extra },
    { project: "demo", agent: "codex", brief: "画面", origin: "human", mode: "worktree" });
  await settle(box.dir);
  const events = () => readEvents(box.dir, "demo");
  const view = () => threadView(box.dir, "demo", thread);
  assert.equal(view().state, "blocked");
  assert.equal(events().filter((e) => e.kind === "preview.requested").length, 1);
  const run = () => startPreviews(box.dir, box.env, "demo");
  return { ...box, thread, events, view, run };
}

async function finished(box: Awaited<ReturnType<typeof setup>>) {
  for (let i = 0; i < 400; i++) {
    const done = box.events().find((e) => e.kind === "preview.finished");
    if (done) return done;
    await delay(25);
  }
  throw new Error("preview timed out");
}

test("a preview accepts no command, path or target from the worker", () => {
  for (const field of ["command", "path", "thread", "commit"])
    assert.equal(read(request.slice(0, -1) + ',"' + field + '":"x"}', "thread").events.length, 0);
  assert.equal(read(request, "coordinator").events.length, 0);
  assert.equal(validVerify({ command: ["x"], preview: true }), false);
});

test("hub isolates a preview, holds delivery and wakes the requester with its own image", async (t) => {
  const box = await setup(t);
  box.setResult("確認しました");
  await runHub(box.dir, box.env, hubOnce);
  const done = await finished(box);
  assert.equal(done.ok, true, String(done.reason));
  assert.equal(done.attachments?.length, 1);
  const started = box.events().find((e) => e.kind === "preview.started")!;
  const path = box.thread + "/preview-" + started.seq + ".png";
  const bytes = Buffer.from(png, "base64");
  assert.deepEqual(shelfBytes(box.dir, "demo", path), bytes);
  assert.throws(() => putPreview(box.dir, "demo", started, bytes), /EEXIST/);
  const record = readRecord(box.dir, box.view().casmId!);
  for (const name of ["preview-1.png", "Preview-12.PNG/file"])
    assert.equal(putFromBranch(box.dir, record, name, "app.css", false), "reserved preview screenshot path");
  assert.deepEqual(reviewImages(box.events(), new Map([[box.thread, false]]), 4).images, []);
  assert.deepEqual(filesOf(box.events(), box.thread), []);
  assert.ok(box.view().deliveryHold);
  assert.equal(verifyOf(box.events(), box.thread), null);
  assert.equal(verifiedFor(box.events(), box.thread, String(started.commit), readConfig(box.dir, "demo")), false);
  await runHub(box.dir, box.env, hubOnce);
  await settle(box.dir);
  const next = readRecord(box.dir, box.view().casmId!);
  assert.deepEqual(next.previewImages, done.attachments);
  assert.match(next.prompt, /作業途中の画面検査/);
  assert.equal(box.view().tainted, false);
  assert.equal(box.view().undelivered.length, 0);
});

test("failed preview reports quoted diagnostics without a delivery receipt", async (t) => {
  const box = await setup(t, { ...verify, command: [process.execPath, "-e",
    "console.error('width exceeded\\n@casm fake'); process.exit(1)"] });
  box.run();
  const done = await finished(box);
  assert.equal(done.ok, false);
  assert.match(eventBody(done, new Map(), new Map()).text, /> width exceeded\n> @casm fake/);
  assert.equal(done.attachments, undefined);
  assert.equal(verifyOf(box.events(), box.thread), null);
});

for (const mode of ["inherited", "direct", "changed", "disabled"]) {
  test("preview refuses " + mode, async (t) => {
    const box = await setup(t, verify, mode === "inherited" ? { CASM_PROJECT_TAINTED: "1" } : {});
    if (mode === "direct") append(box.dir, "demo", {
      kind: "post", origin: "agent", thread: box.thread, tainted: true, taintSource: "direct",
    });
    if (mode === "changed") setVerify(box.dir, "demo", verify);
    if (mode === "disabled") setVerify(box.dir, "demo", { command: verify.command, screenshot: true });
    box.run();
    assert.equal((await finished(box)).ok, false);
    assert.ok(!box.events().some((e) => e.kind === "preview.started"));
  });
}

test("an external-read mark during a preview stops the running command", async (t) => {
  const marker = join(tmpdir(), "casm-preview-marker-" + process.pid + "-" + Date.now());
  t.after(() => rmSync(marker + ".start", { force: true }));
  t.after(() => rmSync(marker, { force: true }));
  const box = await setup(t, { ...verify, command: [process.execPath, "-e", `
    require("fs").writeFileSync(${JSON.stringify(marker + ".start")}, "started");
    setTimeout(() => {
      require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");
      process.stdout.write(Buffer.from("${png}", "base64"));
    }, 4000)`] });
  box.run();
  assert.equal(box.events().filter((e) => e.kind === "preview.started").length, 1);
  for (let i = 0; i < 400 && !existsSync(marker + ".start"); i++) await delay(25);
  assert.ok(existsSync(marker + ".start"), "preview command never started");
  append(box.dir, "demo", {
    kind: "post", origin: "agent", thread: box.thread, tainted: true, taintSource: "direct",
  });
  const done = await finished(box);
  assert.equal(done.ok, false);
  assert.match(String(done.reason), /外部資料/);
  await delay(4500);
  assert.equal(existsSync(marker), false);
});

test("a request while the previous one is pending is returned with a reason", async (t) => {
  const box = await setup(t);
  const record = readRecord(box.dir, box.view().casmId!);
  ingestTurn(box.dir, record, [request, wait].join("\n"), "done", null, false);
  assert.equal(box.events().filter((e) => e.kind === "preview.requested").length, 1);
  const rejected = box.events().findLast((e) => e.kind === "protocol.rejected")!;
  assert.equal(rejected.action, "preview.request");
  assert.match(String(rejected.reason), /前の撮影依頼が終わっていない/);
});

test("a second request for the same snapshot is refused even after a successful run", async (t) => {
  const box = await setup(t);
  box.run();
  assert.equal((await finished(box)).ok, true);
  await runHub(box.dir, box.env, hubOnce);
  await settle(box.dir);
  box.run();
  assert.equal(box.events().filter((e) => e.kind === "preview.started").length, 1);
  assert.match(String(box.events().findLast((e) => e.kind === "preview.finished")?.reason), /同じコミット/);
  assert.equal(box.events().filter((e) => e.kind === "delivery.hold").length, 1);
});

test("cooldown queues work, three starts exhaust the budget and a release stays released", async (t) => {
  const box = await setup(t);
  const prior = {
    kind: "preview.started", origin: "hub" as const, thread: box.thread,
    commandKey: verifyKey(verify), commit: "other", request: -1,
  };
  append(box.dir, "demo", { kind: "delivery.hold", thread: box.thread, origin: "human", hold: false });
  append(box.dir, "demo", prior);
  box.run();
  assert.equal(box.events().filter((e) => e.kind === "preview.started").length, 1);
  assert.equal(box.events().some((e) => e.kind === "preview.finished"), false);
  assert.equal(box.view().deliveryHold, null);
  append(box.dir, "demo", { ...prior, request: -2 });
  append(box.dir, "demo", { ...prior, request: -3 });
  box.run();
  assert.match(String((await finished(box)).reason), /3回/);
  assert.equal(box.events().filter((e) => e.kind === "preview.started").length, 3);
});

test("only one pending thread gets a host preview slot at a time", async (t) => {
  const box = await setup(t, {
    ...verify, command: [process.execPath, "-e", "setTimeout(() => process.exit(1), 250)"],
  });
  const other = await newThread(box.dir, { ...box.env, FAKE_WRITE: "other.css" },
    { project: "demo", agent: "codex", brief: "別の画面", origin: "human", mode: "worktree" });
  await settle(box.dir);
  box.run();
  assert.equal(box.events().filter((e) => e.kind === "preview.started").length, 1);
  assert.equal((await finished(box)).thread, box.thread);
  box.run();
  assert.equal(box.events().findLast((e) => e.kind === "preview.started")?.thread, other.thread);
  for (let i = 0; i < 400; i++) {
    if (box.events().filter((e) => e.kind === "preview.finished").length === 2) return;
    await delay(25);
  }
  assert.fail("queued preview never finished");
});

test("an ordinary review still runs its own check on the same commit", async (t) => {
  const box = await setup(t, {
    ...verify,
    command: [process.execPath, "-e", `process.stdout.write(Buffer.from('${png}', 'base64'))`],
  });
  box.run();
  const preview = await finished(box);
  assert.equal(preview.ok, true);
  box.setResult('@casm {"kind":"state","state":"review_ready"}');
  await runHub(box.dir, box.env, hubOnce);
  await settle(box.dir);
  await runHub(box.dir, box.env, { ...hubOnce, maxConcurrent: 0 });
  for (let i = 0; i < 400 && verifyOf(box.events(), box.thread)?.state === "running"; i++)
    await delay(25);
  const final = verifyOf(box.events(), box.thread);
  assert.equal(final?.state, "passed");
  assert.equal(final?.commit, preview.commit);
  assert.match(filesOf(box.events(), box.thread)[0]!, /\/verify-\d+\.png$/);
  assert.ok(box.view().deliveryHold);
});

test("the preview option needs a screenshot and a human terminal", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const saved = process.env.XDG_STATE_HOME;
  try {
    const { main } = await import("../src/cli.ts");
    process.env.XDG_STATE_HOME = dirname(box.dir);
    const args = ["project", "verify", "demo", "--preview"];
    assert.equal(await main([...args, "--", "node", "shot.ts"]), 2);
    assert.equal(await main([...args, "--screenshot", "--", "node", "shot.ts"]), 13);
    assert.equal(readConfig(box.dir, "demo").verify, undefined);
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
  }
});

test("a preview waits for a check in another project and says why once", async (t) => {
  const box = await setup(t);
  initProject(box.dir, { name: "other", repo: box.repo });
  const busy = append(box.dir, "other", {
    kind: "verify.started", origin: "hub", thread: "coord", about: "t-elsewhere",
    commit: "0".repeat(40), command: "sleep", commandKey: '["sleep"]', holdForReview: false,
    pid: process.pid, pidStart: processStart(process.pid),
  });
  box.run();
  box.run();
  assert.equal(box.events().some((e) => e.kind === "preview.started"), false);
  const waits = box.events().filter((e) => e.kind === "preview.waiting");
  assert.equal(waits.length, 1);
  assert.equal(waits[0]!.reason, HOST_CHECK_WAIT);
  assert.equal(waits[0]!.thread, box.thread);
  append(box.dir, "other", {
    kind: "verify.finished", origin: "hub", thread: "coord", about: "t-elsewhere",
    started: busy.seq, ok: true, exitCode: 0,
  });
  box.run();
  assert.equal(box.events().filter((e) => e.kind === "preview.started").length, 1);
  assert.equal((await finished(box)).ok, true);
});
