import { setTimeout as delay } from "node:timers/promises";
import { processStart } from "../src/state.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  hostCheckGate,
  hostCheckKey,
  waitingHostChecks,
  withdrawHostCheck,
} from "../src/project/host-check.ts";
import { queueWakes, runHub } from "../src/project/hub.ts";
import { say, send } from "../src/project/human.ts";
import { append, initProject, projectPath, readConfig, readEvents } from "../src/project/store.ts";
import { allThreads, newThread } from "../src/project/thread.ts";
import { usageSummary } from "../src/project/usage.ts";
import { hubOnce, human, projectBox, settle } from "./project-helpers.ts";

function snapshot(sampledAt: number) {
  const week = { id: "seven_day", usedPercent: 23.5, sampledAt };
  return JSON.stringify({
    v: 1,
    token: "SECRET",
    providers: {
      claude: {
        status: "supported",
        reason: "/private/SECRET",
        windows: [
          week,
          { ...week, id: "five_hour", usedPercent: 100, limited: true },
          { ...week, id: "SECRET" },
        ],
      },
      codex: { status: "error", reason: "SECRET", windows: [week] },
      antigravity: {
        status: "supported",
        exhausted: true,
        windows: [{ ...week, usedPercent: "SECRET" }],
      },
    },
  });
}

test("only the coordinator gets hub-wide occupancy, queued checks and sanitized current usage", async () => {
  const box = projectBox();
  const hold = box.resultFile + ".hold";
  const keys = ["a", "b"].map((name) => hostCheckKey(box.dir, name, "t", "review"));
  const foreign = hostCheckKey(box.root, "other", "t", "preview");
  try {
    const bin = join(box.root, ".local/bin");
    const config = join(box.root, ".config/casm");
    mkdirSync(bin, { recursive: true });
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "router"), "");
    writeFileSync(join(bin, "casm-usage"), "");
    writeFileSync(
      join(bin, "ai-usage"),
      `#!${process.execPath}
if (process.argv.slice(2).join(" ") !== "current claude codex antigravity --json --timeout 3") process.exit(1);
console.log(${JSON.stringify(snapshot(Date.now()))});
process.exitCode = 1; // one provider failed
`,
      { mode: 0o700 },
    );
    writeFileSync(hold, "");
    box.setResult("ok");
    await newThread(
      box.dir,
      { ...box.env, FAKE_HOLD_FILE: hold },
      {
        project: "demo",
        origin: "human",
        agent: "codex",
        mode: "read-only",
        brief: "work",
      },
    );
    const now = Date.now();
    for (const [index, key] of keys.entries()) hostCheckGate(box.dir, key, "review", now + index);
    withdrawHostCheck(keys[0]!);
    hostCheckGate(box.root, foreign, "preview", now + 2);
    assert.equal(waitingHostChecks(box.dir, now + 121000), 0);
    say(box.dir, "demo", "今の負荷は？", {}, human, false);
    await runHub(box.dir, box.env, { ...hubOnce, maxConcurrent: 6 });
    renameSync(hold, hold + ".released");
    await settle(box.dir);
    assert.equal(waitingHostChecks(box.dir, now + 2), 1);
    const prompts = box.logs().map((log) => log.args.at(-1)!);
    const prompt = prompts.find((p) => p.includes("今の負荷は？"))!;
    const stamp = /全プロジェクト（([^）]+)） 作業枠/.exec(prompt)?.[1];
    assert.ok(stamp && Date.parse(stamp) >= now && Date.parse(stamp) <= Date.now());
    assert.match(prompt, /人の再開枠 0）、ホスト検査の順番待ち 1 件、実行中 0 件/);
    assert.match(prompt, /作業枠 6（使用中 1）、稼働中の担当 1 人/);
    assert.match(prompt, /ホスト検査の順番待ち 1 件/);
    assert.match(prompt, /claude 5時間 100%使用（上限到達）.*週間 23.5%使用.*Z計測/);
    assert.match(prompt, /codex 取得できない.*agy 上限到達/);
    assert.doesNotMatch(prompt, /SECRET|\/private\//);
    assert.equal(prompts.filter((p) => p.includes("モデルの利用枠")).length, 1);
  } finally {
    for (const key of keys) withdrawHostCheck(key);
    withdrawHostCheck(foreign);
    box.cleanup();
  }
});

test("missing, failed and malformed usage, and cache expiry for both success and failure", async () => {
  const box = projectBox();
  try {
    const config = readConfig(box.dir, "demo");
    let now = Date.now();
    const read = () => usageSummary(config, box.env, () => now);
    assert.match(await read(), /取得できない/);
    const script = join(box.root, "usage.mjs");
    const log = join(box.root, "calls");
    config.router = { command: ["unused"], usageCommand: [process.execPath, script] };
    const reply = (out: string, status = 0) =>
      writeFileSync(
        script,
        `
      import { appendFileSync } from "node:fs";
      appendFileSync(${JSON.stringify(log)}, "x");
      console.error("SECRET"); console.log(${JSON.stringify(out)}); process.exitCode = ${status};`,
      );
    reply(snapshot(now), 1);
    const failed = await read();
    assert.match(failed, /取得できない/);
    assert.doesNotMatch(failed, /SECRET|使用/);
    reply(snapshot(now));
    now += 59000;
    assert.equal(await read(), failed);
    now += 1000;
    const success = await read();
    assert.match(success, /週間 23.5%使用/);
    assert.ok(success.includes(new Date(now).toISOString()));
    reply("SECRET");
    now += 1000;
    assert.equal(await read(), success);
    now += 60000;
    assert.match(await read(), /取得できない/);
    assert.equal(readFileSync(log, "utf8"), "xxx");
  } finally {
    box.cleanup();
  }
});

type Box = ReturnType<typeof projectBox>;

function fakeUsage(box: Box, output: string, status = 0) {
  const bin = join(box.root, ".local/bin");
  const config = join(box.root, ".config/casm");
  mkdirSync(bin, { recursive: true });
  mkdirSync(config, { recursive: true });
  const router = join(config, "router");
  const helper = join(bin, "casm-usage");
  const calls = join(box.root, "calls");
  writeFileSync(router, "");
  writeFileSync(helper, "");
  writeFileSync(
    join(bin, "ai-usage"),
    `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(calls)}, "x");
if (process.env.CASM_SELF || process.env.PEDUM_PARENT) process.exit(2);
console.log(${JSON.stringify(output)});
process.exitCode = ${status};
`,
    { mode: 0o700 },
  );
  return { router, helper, calls };
}

test("built-in usage requires both tools and strips worker markers", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const config = readConfig(box.dir, "demo");
  const { router, helper, calls } = fakeUsage(box, snapshot(Date.now()));
  const read = () =>
    usageSummary(config, { ...box.env, CASM_SELF: "worker", PEDUM_PARENT: "parent" });
  for (const path of [router, helper]) {
    renameSync(path, path + ".off");
    assert.match(await read(), /取得できない/);
    assert.equal(existsSync(calls), false);
    renameSync(path + ".off", path);
  }
  assert.match(await read(), /週間 23.5%使用/);
});

test("exit 1 without a provider error rejects even valid readings", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const data = JSON.parse(snapshot(Date.now()));
  data.providers.codex = { status: "supported" };
  const { calls } = fakeUsage(box, JSON.stringify(data), 1);
  const result = await usageSummary(readConfig(box.dir, "demo"), box.env);
  assert.equal(readFileSync(calls, "utf8"), "x");
  assert.match(result, /照会） 取得できない$/);
});

test("freshness rejects stale, future and expired windows independently", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const now = Date.now();
  const boundary = now - 30 * 60_000;
  const data = JSON.parse(snapshot(now));
  data.providers.claude.windows = [
    { id: "five_hour", usedPercent: 11, sampledAt: boundary - 1 },
    { id: "seven_day", usedPercent: 22, sampledAt: now + 1 },
    { id: "monthly", usedPercent: 33, sampledAt: now, resetsAt: now - 1 },
  ];
  data.providers.codex = {
    status: "supported",
    windows: [
      { id: "five_hour", usedPercent: 44, sampledAt: boundary, resetsAt: now + 1 },
      { id: "seven_day", usedPercent: 55, sampledAt: now, resetsAt: now },
    ],
  };
  fakeUsage(box, JSON.stringify(data));
  const result = await usageSummary(readConfig(box.dir, "demo"), box.env, () => now);
  assert.match(result, /claude 取得できない.*codex 5時間 44%使用/);
  assert.doesNotMatch(result, /55%使用/);
});

test("a human resume wakes a worker without querying or including usage", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const { calls } = fakeUsage(box, snapshot(Date.now()));
  box.setResult("ok");
  const { thread } = await newThread(box.dir, box.env, {
    project: "demo",
    origin: "human",
    agent: "codex",
    mode: "read-only",
    brief: "work",
  });
  await settle(box.dir);
  send(box.dir, "demo", thread, "resume worker", {}, human, false);
  const hold = box.resultFile + ".hold";
  writeFileSync(hold, "");
  try {
    await runHub(box.dir, { ...box.env, FAKE_HOLD_FILE: hold }, hubOnce);
    assert.equal(existsSync(calls), false);
    say(box.dir, "demo", "count workers", {}, human, false);
    await runHub(box.dir, box.env, hubOnce);
  } finally {
    renameSync(hold, hold + ".released");
    await settle(box.dir);
  }
  const prompts = box.logs().map((log) => log.args.at(-1)!);
  assert.doesNotMatch(
    prompts.find((p) => p.includes("resume worker"))!,
    /全プロジェクト（|モデルの利用枠/,
  );
  assert.match(
    prompts.find((p) => p.includes("count workers"))!,
    /作業枠 3（使用中 0）、稼働中の担当 1 人（うち人の再開枠 1）/,
  );
});

for (const reason of ["compact", "failed"]) {
  test(`coordinator receives capacity and usage after ${reason}`, async (t) => {
    const box = projectBox();
    t.after(box.cleanup);
    box.setResult("ok");
    if (reason === "compact") {
      writeFileSync(
        join(projectPath(box.dir, "demo"), "project.json"),
        JSON.stringify({ ...readConfig(box.dir, "demo"), compact: { turns: 1 } }),
      );
    }
    say(box.dir, "demo", "initial", {}, human, false);
    await runHub(
      box.dir,
      reason === "failed" ? { ...box.env, FAKE_MODE: "error" } : box.env,
      hubOnce,
    );
    await settle(box.dir);
    box.setResult('@casm {"kind":"handoff","text":"continue"}');
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    fakeUsage(box, snapshot(Date.now()));
    say(box.dir, "demo", "new session", {}, human, false);
    box.setResult("ok");
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    assert.equal(
      readEvents(box.dir, "demo").findLast((e) => e.kind === "coordinator.renewed")?.reason,
      reason,
    );
    const prompt = box.logs().at(-1)!.args.at(-1)!;
    assert.match(prompt, /new session/);
    assert.match(prompt, /作業枠 3/);
    assert.match(prompt, /モデルの利用枠.*週間 23.5%使用/);
  });
}

test("a queued wake that is no longer ready skips the lookup", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  box.setResult("ok");
  say(box.dir, "demo", "once", {}, human, false);
  const jobs: Parameters<typeof queueWakes>[4] = [];
  queueWakes(box.dir, box.env, "demo", readConfig(box.dir, "demo"), jobs, {
    events: readEvents(box.dir, "demo"),
    list: allThreads(box.dir, "demo"),
  });
  await runHub(box.dir, box.env, hubOnce);
  await settle(box.dir);
  const { calls } = fakeUsage(box, snapshot(Date.now()));
  assert.equal(await jobs[0]!.run("coordinator", "load"), null);
  assert.equal(existsSync(calls), false);
});

test("a running host check survives an empty in-memory queue", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  initProject(box.dir, { name: "other", repo: box.repo });
  append(box.dir, "other", {
    kind: "preview.started",
    origin: "hub",
    request: 1,
    pid: process.pid,
    pidStart: processStart(process.pid),
  });
  box.setResult("ok");
  say(box.dir, "demo", "busy?", {}, human, false);
  await runHub(box.dir, box.env, hubOnce);
  await settle(box.dir);
  assert.match(box.logs().at(-1)!.args.at(-1)!, /ホスト検査の順番待ち 0 件、実行中 1 件/);
});

test("usage timeout kills the child and grandchild at five seconds", async (t) => {
  const box = projectBox({}, { ps: "optional" });
  t.after(box.cleanup);
  const config = readConfig(box.dir, "demo");
  const ready = join(box.root, "ready");
  const script = `
    const helper=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},10000)"],{stdio:"ignore"});
    const fs=require("node:fs"), ready=${JSON.stringify(ready)};
    fs.writeFileSync(ready+".tmp",JSON.stringify([process.pid,helper.pid]));
    fs.renameSync(ready+".tmp",ready);
    console.log(${JSON.stringify(snapshot(Date.now()))});
  `;
  config.router = { command: ["unused"], usageCommand: [process.execPath, "-e", script] };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = usageSummary(config, box.env);
  const deadline = Date.now() + 4000;
  while (!existsSync(ready) && Date.now() < deadline) await delay(10);
  const pids: number[] = JSON.parse(readFileSync(ready, "utf8"));
  try {
    t.mock.timers.tick(4999);
    assert.equal(await Promise.race([result, delay(30, "pending")]), "pending");
    assert.ok(pids.every(alive));
    t.mock.timers.tick(1);
    assert.match(await Promise.race([result, delay(1000, "pending")]), /取得できない/);
    const end = Date.now() + 2000;
    while (pids.some(alive) && Date.now() < end) await delay(10);
    assert.deepEqual(pids.filter(alive), []);
  } finally {
    for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
  }
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
    return false;
  }
};

test("usage rejects spawn failures and oversized stdout or stderr", async (t) => {
  const box = projectBox({}, { ps: "optional" });
  t.after(box.cleanup);
  const config = readConfig(box.dir, "demo");
  const read = (usageCommand: string[]) =>
    usageSummary({ ...config, router: { command: ["unused"], usageCommand } }, box.env);
  assert.match(await read([join(box.root, "missing")]), /取得できない/);
  for (const stream of ["stdout", "stderr"]) {
    // Leading whitespace leaves stdout valid JSON even when the byte limit is exceeded.
    const script = `process.${stream}.write(" ".repeat(65537)); console.log(${JSON.stringify(snapshot(Date.now()))});`;
    assert.match(await read([process.execPath, "-e", script]), /照会） 取得できない$/);
  }
});
