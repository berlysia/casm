// casm project commands: --help, the start guide, next steps after init and guiding errors.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, initGitRepo, sandbox } from "./helpers.ts";

const COMMANDS = [
  "project",
  "thread",
  "say",
  "answer",
  "inbox",
  "feedback",
  "watch",
  "follow",
  "hub",
  "web",
  "coordinator",
  "memory",
  "files",
];

test("every project command answers -h, --help and help on stdout with exit 0", async () => {
  const box = sandbox();
  try {
    const runs = COMMANDS.flatMap((name) =>
      ["-h", "--help", "help"].map(async (flag) => ({
        name,
        flag,
        result: await cli(box.env, [name, flag]),
      })),
    );
    for (const { name, flag, result } of await Promise.all(runs)) {
      assert.equal(result.code, 0, `${name} ${flag}: ${result.stderr}`);
      assert.equal(result.stderr, "", `${name} ${flag}`);
      assert.match(result.stdout, new RegExp(`^casm ${name} — `), `${name} ${flag}`);
      assert.match(result.stdout, /使い方:/, `${name} ${flag}`);
      assert.match(result.stdout, /例:/, `${name} ${flag}`);
    }
  } finally {
    box.cleanup();
  }
});

test("thread help covers hold at creation and release", async (t) => {
  const box = sandbox();
  t.after(box.cleanup);
  const sub = await cli(box.env, ["thread", "--help"]);
  assert.match(sub.stdout, /--hold-reason/);
  assert.match(sub.stdout, /thread hold .*--off/);
  assert.match(sub.stdout, /標準入力と標準エラーに端末/);
  assert.match(sub.stdout, /--hold -- "依頼文"/);
});

test("thread new --hold explains how to submit a piped brief from a terminal", async (t) => {
  const box = sandbox();
  t.after(box.cleanup);
  const args = ["thread", "new", "demo", "codex", "--hold", "--", "-"];
  const result = await cli(box.env, args, "作業");
  assert.equal(result.code, 13);
  assert.match(result.stderr, /標準入力と標準エラーに端末/);
  assert.match(result.stderr, /--hold -- "依頼文"/);
});

test("--help after a subcommand also shows the help, but not inside the text after --", async () => {
  const box = sandbox();
  try {
    const sub = await cli(box.env, ["thread", "new", "--help"]);
    assert.equal(sub.code, 0, sub.stderr);
    assert.match(sub.stdout, /^casm thread — /);
    // After -- the words are the message, so --help there is not a request for help.
    const text = await cli(box.env, ["say", "nope", "--", "--help"]);
    assert.equal(text.code, 2);
    assert.match(text.stderr, /Project not found: nope/);
  } finally {
    box.cleanup();
  }
});

test("casm project shows the four steps; bare it exits 2, with --help 0", async () => {
  const box = sandbox();
  try {
    const [bare, helped] = await Promise.all([
      cli(box.env, ["project"]),
      cli(box.env, ["project", "--help"]),
    ]);
    assert.equal(bare.code, 2);
    assert.equal(helped.code, 0);
    assert.equal(bare.stdout, helped.stdout);
    for (const step of [
      "1. casm project init <name> --cwd <repo>",
      "2. casm hub run --project <name>",
      '3. casm say <name> -- "依頼内容"',
      "4. casm watch <name>",
      "casm inbox <name>",
    ])
      assert.ok(helped.stdout.includes(step), step);
  } finally {
    box.cleanup();
  }
});

test("casm --help splits worker and project commands and points to casm project --help", async () => {
  const box = sandbox();
  try {
    const result = await cli(box.env, ["--help"]);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /worker \/ session 操作/);
    assert.match(result.stdout, /project（調整役とスレッドで仕事を進める）/);
    assert.ok(result.stdout.includes("casm project --help"));
    assert.ok(result.stdout.includes("casm hub run --project <name>"));
    const spawnHelp = await cli(box.env, ["spawn", "--help"]);
    assert.equal(spawnHelp.code, 0, spawnHelp.stderr);
    assert.match(spawnHelp.stdout, /casm spawn <agent>/);
    assert.doesNotMatch(spawnHelp.stdout, /resume/);
  } finally {
    box.cleanup();
  }
});

test("an exit-2 error shows a short usage, not the whole help", async () => {
  const box = sandbox();
  try {
    const [unknown, option, missing] = await Promise.all([
      cli(box.env, ["nope"]),
      cli(box.env, ["spawn", "claude", "--bad", "--", "hi"]),
      cli(box.env, ["say", "demo"]),
    ]);
    assert.equal(unknown.code, 2);
    assert.equal(unknown.stderr, "casm: unknown command: nope\nusage: casm --help\n");
    assert.equal(option.code, 2);
    assert.match(option.stderr, /usage:\n {2}casm spawn <agent>/);
    assert.doesNotMatch(option.stderr, /casm resume/);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /usage: casm say --help/);
    assert.ok(missing.stderr.split("\n").length < 6, missing.stderr);
  } finally {
    box.cleanup();
  }
});

test("text errors explain that the text goes after -- as one argument, with an example", async () => {
  const box = sandbox();
  try {
    const [none, two, value] = await Promise.all([
      cli(box.env, ["say", "demo"]),
      cli(box.env, ["say", "demo", "--", "fix", "it"]),
      cli(box.env, ["thread", "new", "demo", "codex", "--title"]),
    ]);
    assert.equal(none.code, 2);
    assert.match(none.stderr, /Expected -- <text\|->.*1 つの引数.*例: casm say my-app -- "/);
    assert.equal(two.code, 2);
    assert.match(two.stderr, /Expected one text after -- \(got 2\).*引用符/);
    assert.equal(value.code, 2);
    assert.match(value.stderr, /Missing value for --title — --title <値>/);
  } finally {
    box.cleanup();
  }
});

test("init keeps JSON on stdout and prints the next three steps on stderr", async () => {
  const box = sandbox();
  try {
    const repo = join(box.root, "repo");
    mkdirSync(repo);
    initGitRepo(repo, box.env);
    const empty = await cli(box.env, ["project", "list"]);
    assert.equal(empty.code, 0);
    assert.match(empty.stdout, /casm project init <name> --cwd <repo>/);
    const out = await cli(box.env, ["project", "init", "my-app", "--cwd", repo]);
    assert.equal(out.code, 0, out.stderr);
    const parsed = JSON.parse(out.stdout) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).toSorted(), ["dir", "project"]);
    for (const step of [
      "casm hub run --project my-app",
      'casm say my-app -- "依頼内容"',
      "casm watch my-app",
    ])
      assert.ok(out.stderr.includes(step), step);
    const reserved = await cli(box.env, ["project", "init", "help", "--cwd", repo]);
    assert.equal(reserved.code, 2);
    const noCwd = await cli(box.env, ["project", "init", "other"]);
    assert.equal(noCwd.code, 2);
    assert.match(noCwd.stderr, /--cwd is required.*casm project init other --cwd/);
  } finally {
    box.cleanup();
  }
});

test("name, thread, card and project errors say what is valid and where to look", async () => {
  const box = sandbox();
  try {
    const repo = join(box.root, "repo");
    mkdirSync(repo);
    initGitRepo(repo, box.env);
    assert.equal((await cli(box.env, ["project", "init", "demo", "--cwd", repo])).code, 0);
    const [name, thread, card, missing] = await Promise.all([
      cli(box.env, ["inbox", "Demo"]),
      cli(box.env, ["thread", "read", "demo", "t-1"]),
      cli(box.env, ["answer", "demo", "12", "1"]),
      cli(box.env, ["inbox", "nope"]),
    ]);
    assert.equal(name.code, 2);
    assert.match(name.stderr, /Invalid project name: "Demo" — 小文字英数字とハイフンで 1〜40 文字/);
    assert.equal(thread.code, 2);
    assert.match(thread.stderr, /Invalid thread id: "t-1" — .*casm thread list <project>/);
    assert.equal(card.code, 2);
    assert.match(card.stderr, /Invalid card id: "12" — .*casm inbox <project>/);
    assert.equal(missing.code, 2);
    assert.match(
      missing.stderr,
      /Project not found: nope — .*casm project list.*casm project init nope/,
    );
  } finally {
    box.cleanup();
  }
});

test("a person-only command run without a terminal points to the terminal or the web window", async () => {
  const box = sandbox();
  try {
    const repo = join(box.root, "repo");
    mkdirSync(repo);
    initGitRepo(repo, box.env);
    assert.equal((await cli(box.env, ["project", "init", "demo", "--cwd", repo])).code, 0);
    const result = await cli(box.env, ["memory", "write", "demo", "style", "--", "x"]);
    assert.equal(result.code, 13);
    assert.match(result.stderr, /needs the person at a terminal.*自分の端末.*Web の窓/);
  } finally {
    box.cleanup();
  }
});

test("a missing or open web.json tells how to fix it with chmod 600 and tailscale status", async () => {
  const box = sandbox();
  try {
    const missing = await cli(box.env, ["web"]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /casm web needs .*web\.json.*chmod 600.*tailscale status --json/);
    const config = join(box.dir, "web.json");
    writeFileSync(config, '{"owner": "a@b.c", "host": "m.t.ts.net"}', { mode: 0o644 });
    chmodSync(config, 0o644);
    const open = await cli(box.env, ["web"]);
    assert.equal(open.code, 3);
    assert.match(open.stderr, /Unsafe web\.json permissions.*chmod 600/);
  } finally {
    box.cleanup();
  }
});

test("a worker cannot set or release hold from the CLI", async (t) => {
  const box = sandbox({ CASM_SELF: "worker" });
  t.after(box.cleanup);
  for (const args of [
    ["new", "demo", "codex", "--hold", "--", "作業"],
    ["hold", "demo", "t-12345678"],
    ["hold", "demo", "t-12345678", "--off"],
  ]) {
    const result = await cli(box.env, ["thread", ...args]);
    assert.equal(result.code, 13, result.stderr);
  }
});
