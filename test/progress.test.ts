// Every command that can wait says so on stderr (src/progress.ts); stdout stays machine output.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { LIVENESS } from "../src/progress.ts";
import { runHub } from "../src/project/hub.ts";
import { say } from "../src/project/human.ts";
import { cli, sandbox, until } from "./helpers.ts";
import { human, projectBox, settle } from "./project-helpers.ts";

const cliPath = join(fileURLToPath(new URL("..", import.meta.url)), "src", "cli.ts");

// "spawn", "hub run", "web" ... : the command words of each usage line in casm --help.
function commandsInUsage(usage: string): Set<string> {
  const keys = new Set<string>();
  for (const raw of usage.split("\n")) {
    if (!/^ {2}[a-z]/.test(raw)) continue;
    for (const part of raw.trim().split(" | ")) {
      if (!/^[a-z]/.test(part)) continue;
      const words = part.split(/\s+/);
      const first = words[0]!;
      const second = words[1];
      if (second === undefined || !/^[a-z|]+$/.test(second)) keys.add(first);
      else for (const sub of second.split("|")) keys.add(`${first} ${sub}`);
    }
  }
  return keys;
}

test("every command in casm --help says whether it announces itself", async () => {
  const box = sandbox();
  try {
    const help = await cli(box.env, ["--help"]);
    assert.equal(help.code, 0, help.stderr);
    const listed = commandsInUsage(help.stdout);
    // Lines of the "はじめ方" block are examples, not usage.
    listed.delete("casm");
    const missing = [...listed].filter((key) => !(key in LIVENESS));
    assert.deepEqual(
      missing,
      [],
      "add each new command to LIVENESS in src/progress.ts (see docs/development.md)",
    );
    const stale = Object.keys(LIVENESS).filter((key) => !listed.has(key));
    assert.deepEqual(stale, [], "LIVENESS names a command that casm --help no longer lists");
  } finally {
    box.cleanup();
  }
});

test("hub run says it started, each project's state, each change, and that it stopped", async () => {
  const box = projectBox();
  try {
    box.setResult("ok");
    const child = spawn(process.execPath, [cliPath, "hub", "run", "--project", "demo"], {
      env: box.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data: string) => (stdout += data));
    child.stderr.setEncoding("utf8").on("data", (data: string) => (stderr += data));
    const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
    let code: number | null;
    try {
      await until(() => stderr.includes("demo: 調整役 未起動"), 15_000);
      assert.match(stderr, /^casm hub: \[\d\d:\d\d:\d\d\] 動き始めた（対象: demo、/);
      assert.equal(stdout, "");
      say(box.dir, "demo", "README を直して", {}, human, false);
      await until(() => /casm hub: \[[\d:]+\] demo 調整役: 待機中 → /.test(stderr), 15_000);
    } finally {
      // Even on timeout, stop new launches before waiting for the detached worker's last writes.
      child.kill("SIGTERM");
      code = await closed;
      await settle(box.dir);
    }
    assert.equal(code, 0, stderr);
    assert.match(stderr, /casm hub: \[[\d:]+\] 止める/);
    assert.match(stderr, /casm hub: \[[\d:]+\] 止まった（起動・再開したエージェント 1 回）\n$/);
    assert.deepEqual(JSON.parse(stdout), { woke: 1 });
  } finally {
    box.cleanup();
  }
});

test("hub run --once reports through the given callback", async () => {
  const box = projectBox();
  try {
    const lines: string[] = [];
    await runHub(box.dir, box.env, {
      project: "demo",
      once: true,
      maxConcurrent: 3,
      report: (text) => lines.push(text),
    });
    assert.deepEqual(lines, [
      "一巡する（対象: demo）",
      "demo: 調整役 未起動、スレッド 0 件",
      "一巡した（起動・再開したエージェント 0 回）",
    ]);
  } finally {
    box.cleanup();
  }
});

test("foreground spawn and wait say what they wait for; stdout stays one JSON", async () => {
  const box = sandbox({ FAKE_DELAY_MS: "200" });
  try {
    const spawned = await cli(box.env, [
      "spawn",
      "claude",
      "--read-only",
      "--cwd",
      box.root,
      "--",
      "hi",
    ]);
    assert.equal(spawned.code, 0, spawned.stderr);
    const session = JSON.parse(spawned.stdout) as { handle: string };
    assert.match(
      spawned.stderr,
      /^casm spawn: claude:\S+ が動き出した（read-only）。終わるまで待つ/,
    );
    assert.match(spawned.stderr, new RegExp(`casm spawn: ${session.handle} は done\\n$`));

    const background = await cli(box.env, [
      "spawn",
      "claude",
      "--read-only",
      "--background",
      "--cwd",
      box.root,
      "--",
      "hi",
    ]);
    const running = JSON.parse(background.stdout) as { handle: string };
    assert.match(background.stderr, /を裏で動かした。終わりを待つなら casm wait /);
    const waited = await cli(box.env, ["wait", running.handle]);
    assert.equal(waited.code, 0, waited.stderr);
    assert.match(
      waited.stderr,
      new RegExp(`^casm wait: ${running.handle} が終わるのを待つ（時間制限なし）`),
    );
    assert.match(waited.stderr, /casm wait: claude:\S+ は done\n$/);
    assert.equal((JSON.parse(waited.stdout) as { status: string }).status, "done");
  } finally {
    box.cleanup();
  }
});

test("follow says what it waits for on stderr, and keeps stdout to JSON lines", async () => {
  const box = projectBox();
  try {
    const followed = await cli(box.env, ["follow", "demo", "--timeout", "0.2"]);
    assert.equal(followed.code, 10, followed.stderr);
    assert.match(
      followed.stderr,
      /^casm follow: demo の seq \d+ より後の返信・カード・報告を最大 0.2 秒待つ/,
    );
    assert.equal(JSON.parse(followed.stdout).kind, "timeout");
  } finally {
    box.cleanup();
  }
});
