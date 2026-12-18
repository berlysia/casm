import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  hostCheckGate,
  hostCheckKey,
  waitingHostChecks,
  withdrawHostCheck,
} from "../src/project/host-check.ts";
import { runHub } from "../src/project/hub.ts";
import { say } from "../src/project/human.ts";
import { readConfig } from "../src/project/store.ts";
import { newThread } from "../src/project/thread.ts";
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
    assert.equal(waitingHostChecks(box.dir, now + 121000), 0);
    say(box.dir, "demo", "今の負荷は？", {}, human, false);
    await runHub(box.dir, box.env, { ...hubOnce, maxConcurrent: 6 });
    renameSync(hold, hold + ".released");
    await settle(box.dir);
    const prompts = box.logs().map((log) => log.args.at(-1)!);
    const prompt = prompts.find((p) => p.includes("今の負荷は？"))!;
    assert.match(prompt, /作業枠 6（使用中 1）、稼働中の担当 1 人/);
    assert.match(prompt, /ホスト検査の順番待ち 1 件/);
    assert.match(prompt, /claude 5時間 100%使用（上限到達）.*週間 23.5%使用.*Z計測/);
    assert.match(prompt, /codex 取得できない.*agy 上限到達/);
    assert.doesNotMatch(prompt, /SECRET|\/private\//);
    assert.equal(prompts.filter((p) => p.includes("モデルの利用枠")).length, 1);
  } finally {
    for (const key of keys) withdrawHostCheck(key);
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
