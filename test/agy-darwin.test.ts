import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { processSubstitution, ptyProbe, withPeerPty } from "../docs/agy-pty.ts";
import { agy } from "../src/adapters/agy.ts";
import { prepareDarwinAgy } from "../src/agy-darwin.ts";
import { writeConfined } from "../src/proc.ts";
import { agySandboxPlan, bwrapArgs, sandboxed } from "../src/sandbox.ts";
import { ensureState, listRecords, saveRecord } from "../src/state.ts";
import { parentRecord, sandbox } from "./helpers.ts";

test("darwin agy keeps the gate closed and isolates HOME, temp, OAuth and quipu on resume", (t) => {
  assert.equal(writeConfined(agy, "darwin"), false);
  assert.equal(writeConfined(agy, "linux"), true);
  const box = sandbox({}, false, { ps: "optional" });
  t.after(box.cleanup);
  const state = ensureState(box.dir);
  const work = join(state, "worktrees", "one");
  const auth = join(box.root, ".gemini", "antigravity-cli");
  const active = join(box.root, ".local", "share", "quipu-active");
  for (const path of [work, auth, active]) mkdirSync(path, { recursive: true });
  const prepare = (id: string, cwd = join(state, "worktrees", id)) => {
    mkdirSync(cwd, { recursive: true });
    return prepareDarwinAgy(box.env, state, id, cwd);
  };
  assert.throws(() => prepare("one"), /OAuth/);
  const legacy = join(auth, "antigravity-oauth-token");
  writeFileSync(legacy, "fake");
  assert.equal(prepare("old").plan.agyOAuth?.token, legacy);
  const unified = legacy + "-unified";
  writeFileSync(unified, "fake");
  const { env, plan } = prepare("one");
  const home = join(state, "agy-state", "one");
  assert.equal(env.HOME, home);
  assert.equal(env.TMPDIR, join(home, "tmp"));
  assert.equal(env.TMPPREFIX, join(home, "tmp", "zsh"));
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, ".gemini", "antigravity-unified-session")).size, 0);
  assert.equal(
    readlinkSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified")),
    unified,
  );
  assert.equal(realpathSync(join(home, ".local/share/quipu-active")), active);
  const bin = join(box.root, ".local", "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "quipu"),
    '#!/bin/sh\nexec node "$HOME/.local/share/quipu-active/cli.js" "$@"\n',
    { mode: 0o700 },
  );
  writeFileSync(join(active, "cli.js"), "console.log(process.argv[2])");
  const result = spawnSync("quipu", ["lint"], { cwd: work, env, encoding: "utf8" });
  assert.equal(result.stdout, "lint\n");
  assert.equal(prepare("one").env.HOME, home);
  assert.notEqual(prepare("two").env.HOME, home);
  assert.deepEqual(plan.exposedWritable, [work, home]);
  assert(plan.hiddenExtra.includes(state));
  const launch = sandboxed(plan, "agy", [], "darwin");
  assert.equal(launch.command, "/usr/bin/sandbox-exec");
  const profile = launch.args[1]!;
  for (const path of ["/usr/bin/security", "/bin/launchctl", "/usr/bin/open"]) {
    assert(profile.includes(`(deny process-exec (literal "${path}"))`));
    assert(profile.includes(`(deny file-read-data (literal "${path}"))`));
  }
  assert(profile.includes('(literal "/dev/ptmx")'));
  assert(profile.includes('(literal "/dev/tty")'));
  assert(profile.includes('(regex #"^/dev/fd/[0-9]+$")'));
  assert(!profile.includes('(subpath "/dev/fd")'));
  assert(!profile.includes("/dev/dtracehelper"));
  assert(profile.includes("(allow pseudo-tty)"));
  const slave = '(regex #"^/dev/ttys[0-9]+$")';
  assert.deepEqual(
    profile.split("\n").filter((line) => line.includes("/dev/ttys")),
    [
      `(deny file-read* file-write* file-ioctl ${slave})`,
      `(allow file-read* file-write* file-ioctl (require-all ${slave} (extension "com.apple.sandbox.pty")))`,
    ],
  );
  assert(!profile.includes('(subpath "/dev")'));
  const cli = join(home, ".gemini", "antigravity-cli");
  for (const path of [join(home, ".gemini"), cli, join(cli, "antigravity-oauth-token-unified")]) {
    const rule = `(deny file-write* (literal "${path}"))`;
    assert(profile.indexOf(rule) > profile.lastIndexOf("(allow file-write*"));
  }
  assert(profile.includes(`(allow file-read* (literal "${unified}"))`));
  assert(profile.includes(`(deny file-write* (literal "${unified}"))`));
  assert(!profile.includes(`"${legacy}"`));
  assert(!profile.includes('(subpath "/private/tmp")'));
  assert(!profile.includes('(subpath "/private/var/folders")'));
  assert.throws(() => prepare("one", state), /Unsafe/);
  assert.throws(() => prepare("one", auth), /Unsafe/);
  assert.throws(() => prepare("two", work), /Unsafe/);
  symlinkSync(work, join(state, "agy-state", "bad"));
  assert.throws(() => prepare("bad"), /Unsafe/);
});

test("Linux keeps the original agy state overlay and legacy credential mount", (t) => {
  const box = sandbox({}, false, { ps: "optional" });
  t.after(box.cleanup);
  const auth = join(box.root, ".gemini", "antigravity-cli");
  mkdirSync(auth, { recursive: true });
  const token = join(auth, "antigravity-oauth-token");
  writeFileSync(token, "fake");
  writeFileSync(token + "-unified", "fake");
  const state = join(box.dir, "agy-state", "one");
  const plan = agySandboxPlan(box.root, box.dir, state, "/repo", true, box.env);
  assert.deepEqual(bwrapArgs(plan, [], "agy").slice(-8), [
    "--bind",
    state,
    auth,
    "--ro-bind",
    token,
    token,
    "--",
    "agy",
  ]);
});

test("darwin agy rejects a redirected host token", (t) => {
  const box = sandbox({}, false, { ps: "optional" });
  t.after(box.cleanup);
  const auth = join(box.root, ".gemini", "antigravity-cli");
  mkdirSync(auth, { recursive: true });
  symlinkSync(join(box.root, "bin", "agy.ts"), join(auth, "antigravity-oauth-token"));
  assert.throws(
    () => prepareDarwinAgy(box.env, ensureState(box.dir), "id", join(box.root, "bin")),
    /OAuth/,
  );
});

test("worker wraps initial and resumed agy writes and keeps hidden targets behind Seatbelt", (t) => {
  const box = sandbox();
  t.after(box.cleanup);
  const dir = ensureState(box.dir);
  const auth = join(box.root, ".gemini", "antigravity-cli");
  mkdirSync(auth, { recursive: true });
  const token = join(auth, "antigravity-oauth-token-unified");
  writeFileSync(token, "fake");
  const keys = join(box.root, "private-keys");
  mkdirSync(keys);
  symlinkSync(keys, join(box.root, ".ssh"));
  for (const resume of [false, true]) {
    const alias = parentRecord(dir, null);
    const record = listRecords(dir).find((entry) => entry.aliases.includes(alias))!;
    const id = record.casmId;
    const cwd = join(dir, "worktrees", id);
    mkdirSync(cwd, { recursive: true });
    saveRecord(dir, {
      ...record,
      agent: "agy",
      aliases: ["agy:casm-" + id],
      write: true,
      mode: "worktree",
      cwd,
      resume,
      nativeId: resume ? "agy-1" : null,
      outputFile: join(dir, id + ".stdout"),
      errorFile: join(dir, id + ".stderr"),
    });
    // Exercise the real worker below the closed start gate. Stop at spawn, before
    // any agent or sandbox runs. Keep the mock and platform override in this child.
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import childProcess from "node:child_process";
        import { syncBuiltinESMExports } from "node:module";
        import { worker } from "./src/proc.ts";
        Object.defineProperty(process, "platform", {value: "darwin"});
        childProcess.spawn = (command, args, options) => {
          console.log(JSON.stringify({command, args, home: options.env.HOME}));
          process.exit(0);
        };
        syncBuiltinESMExports();
        await worker(process.argv[1], process.argv[2]);
        `,
        dir,
        id,
      ],
      { env: box.env, encoding: "utf8", timeout: 10000 },
    );
    assert.equal(result.status, 0, result.stderr);
    const { command, args, home } = JSON.parse(result.stdout);
    assert.equal(command, "/usr/bin/sandbox-exec");
    assert.equal(home, join(dir, "agy-state", id));
    assert.equal(args[0], "-p");
    assert.equal(args[2], "agy");
    assert.equal(args.includes("--conversation"), resume);
    assert.match(args.at(-1), /BypassSandbox: true/);
    assert(args.at(-1).includes('mktemp "$TMPDIR/x.XXXXXX"'));
    const lines: string[] = args[1].split("\n");
    const deny = lines.findIndex((line) => line.startsWith("(deny file-read* "));
    assert(deny >= 0);
    for (const path of [dir, keys, join(box.root, ".ssh"), join(box.root, ".gemini")])
      assert(lines[deny]!.includes(`(subpath "${path}")`));
    for (const filter of [`(subpath "${cwd}")`, `(subpath "${home}")`, `(literal "${token}")`]) {
      const allow = lines.findIndex(
        (line) => line.startsWith("(allow file-read* ") && line.includes(filter),
      );
      assert(allow > deny);
    }
  }
});

test("PTY probe reads zsh output and mktemp uses private temp storage", (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const box = sandbox({}, false, { ps: "optional" });
  t.after(box.cleanup);
  const options = {
    env: { ...box.env, TMPPREFIX: join(box.root, "zsh") },
    timeout: 10000,
    encoding: "utf8" as const,
  };
  const result = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", ptyProbe], options);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "PTY_OK");
  const temp = spawnSync("/bin/zsh", ["-fc", '/usr/bin/mktemp "$TMPDIR/x.XXXXXX"'], options);
  assert.equal(temp.status, 0, temp.stderr);
  assert(temp.stdout.startsWith(join(box.root, "x.")));
  assert(statSync(temp.stdout.trim()).isFile());
  const peer = spawnSync(
    "/usr/bin/python3",
    ["-I", "-B", "-c", withPeerPty, process.execPath, "-e", "console.log(process.argv[1])"],
    options,
  );
  assert.equal(peer.status, 0, peer.stderr);
  assert.match(peer.stdout.trim(), /^\/dev\/ttys[0-9]+$/);
});

test("Seatbelt protects the OAuth link and allows zsh process substitution", (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const box = sandbox({}, false, { ps: "optional" });
  t.after(box.cleanup);
  const auth = join(box.root, ".gemini", "antigravity-cli");
  mkdirSync(auth, { recursive: true });
  const token = join(auth, "antigravity-oauth-token-unified");
  writeFileSync(token, "fake");
  const dir = ensureState(box.dir);
  const cwd = join(dir, "worktrees", "one");
  mkdirSync(cwd, { recursive: true });
  const { env, plan } = prepareDarwinAgy(box.env, dir, "one", cwd);
  const link = plan.agyOAuth!.tokenLink;
  const launch = sandboxed(plan, process.execPath, [
    "-e",
    `
    const fs = require("node:fs");
    const file = process.argv[1];
    fs.writeFileSync(file + ".new", "replacement");
    require("node:assert/strict").throws(
      () => fs.renameSync(file + ".new", file),
      (error) => error.code === "EPERM" || error.code === "EACCES"
    );
    `,
    link,
  ]);
  const result = spawnSync(launch.command, launch.args, { cwd, env, encoding: "utf8" });
  if (result.status === 71 && result.stderr.includes("sandbox_apply: Operation not permitted"))
    return t.skip("the outer sandbox prevents applying a second Seatbelt profile");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readlinkSync(link), token);
  assert.equal(prepareDarwinAgy(box.env, dir, "one", cwd).env.HOME, env.HOME);
  const shell = sandboxed(plan, "/bin/zsh", ["-fc", processSubstitution]);
  const tee = spawnSync(shell.command, shell.args, { cwd, env, encoding: "utf8", timeout: 5000 });
  assert.equal(tee.status, 0, tee.stderr);
  assert.equal(tee.stdout, "FD_OK");
  assert.equal(tee.stderr, "FD_OK");
});
