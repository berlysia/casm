import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { test } from "node:test";
import { processSubstitution, ptyProbe, withPeerPty } from "../docs/agy-pty.ts";
import { agy } from "../src/adapters/agy.ts";
import { checkDarwinAgy, prepareDarwinAgy } from "../src/agy-darwin.ts";
import { writeConfined } from "../src/proc.ts";
import { agySandboxPlan, bwrapArgs, sandboxed } from "../src/sandbox.ts";
import { ensureState, listRecords, saveRecord } from "../src/state.ts";
import { parentRecord, sandbox } from "./helpers.ts";
import { inSandbox, needs } from "./requirements.ts";

const needsPty = await needs("pty");

test("darwin agy allows writes and isolates HOME, temp, OAuth and quipu on resume", (t) => {
  assert.equal(writeConfined(agy, "darwin"), true);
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
  const repo = join(box.root, "repo");
  mkdirSync(repo);
  assert.throws(() => prepare("one", repo), /Unsafe agy/);
  for (const cwd of [repo, work]) {
    const fallback = prepareDarwinAgy(box.env, state, "one", cwd, false);
    assert.deepEqual(fallback.plan.exposedWritable, [home]);
    assert.deepEqual(fallback.plan.exposedReadOnly, [cwd]);
    assert.equal(fallback.env.HOME, home);
  }
  assert(plan.hiddenExtra.includes(state));
  const sibling = join(state, "..", "pedum");
  assert(plan.hiddenExtra.includes(sibling));
  const other = join(box.root, "other-state");
  mkdirSync(other);
  symlinkSync(other, sibling);
  assert.throws(() => prepare("one", other), /Unsafe agy/);
  assert(prepare("one").plan.hiddenExtra.includes(other));
  const launch = sandboxed(plan, "agy", [], "darwin");
  assert.equal(launch.command, "/usr/bin/sandbox-exec");
  const profile = launch.args[1]!;
  for (const path of ["/usr/bin/security", "/bin/launchctl", "/usr/bin/open"]) {
    assert(profile.includes(`(deny process-exec (literal "${path}"))`));
    assert(profile.includes(`(deny file-read-data (literal "${path}"))`));
  }
  assert(profile.includes('(literal "/dev/ptmx")'));
  assert(profile.includes('(literal "/dev/tty")'));
  const lines = profile.split("\n");
  assert.deepEqual(
    lines.filter((line) => line.includes("/dev/fd/")),
    ['(allow file-write-data (regex #"^/dev/fd/[0-9]+$"))'],
  );
  const metadata = lines.filter((line) => line.startsWith("(allow file-read-metadata"));
  assert.deepEqual(
    metadata,
    [state, join(state, "worktrees"), join(state, "agy-state")].map(
      (path) => `(allow file-read-metadata (literal "${path}"))`,
    ),
  );
  const hideState = lines.find((line) => line.startsWith("(deny file-read* (subpath "));
  assert(hideState?.includes(`(subpath "${state}")`));
  assert(lines.indexOf(metadata[0]!) > lines.indexOf(hideState!));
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
  const dir = ensureState(box.dir);
  const cwd = join(dir, "worktrees", "id");
  mkdirSync(cwd, { recursive: true });
  assert.throws(() => prepareDarwinAgy(box.env, dir, "id", cwd), /OAuth/);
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
    // Exercise the real worker. Stop at spawn, before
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
        const sync = childProcess.spawnSync;
        let checks = 0;
        let detectedMissingSeatbelt = false;
        childProcess.spawnSync = (command, args, options) => {
          if (command === "/usr/bin/sandbox-exec") {
            checks++;
            detectedMissingSeatbelt = sync(args[2], args.slice(3), options).status === 2;
            return {status: 0, stdout: "confined\\n"};
          }
          return sync(command, args, options);
        };
        childProcess.spawn = (command, args, options) => {
          console.log(JSON.stringify({checks, detectedMissingSeatbelt, command, args, home: options.env.HOME}));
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
    const { checks, detectedMissingSeatbelt, command, args, home } = JSON.parse(result.stdout);
    assert.equal(checks, 1);
    assert.equal(detectedMissingSeatbelt, true);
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

test("PTY probe reads zsh output and mktemp uses private temp storage", needsPty, (t) => {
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

test("Seatbelt protects the OAuth link and descriptors and allows zsh process substitution", (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const box = sandbox({}, false, { ps: "optional" });
  t.after(box.cleanup);
  const home = join(box.root, "home");
  const auth = join(home, ".gemini", "antigravity-cli");
  mkdirSync(auth, { recursive: true });
  const token = join(auth, "antigravity-oauth-token-unified");
  writeFileSync(token, "fake");
  const dir = ensureState(box.dir);
  const cwd = join(dir, "worktrees", "one");
  mkdirSync(cwd, { recursive: true });
  const bin = join(home, ".local", "bin");
  const active = join(home, ".local", "share", "quipu-active");
  mkdirSync(bin, { recursive: true });
  mkdirSync(active, { recursive: true });
  writeFileSync(
    join(bin, "quipu"),
    '#!/bin/sh\nexec node "$HOME/.local/share/quipu-active/cli.js" "$@"\n',
    { mode: 0o700 },
  );
  writeFileSync(join(active, "cli.js"), 'console.log(process.argv[2])');
  const hostEnv = { ...box.env, HOME: home };
  const { env, plan } = prepareDarwinAgy(hostEnv, dir, "one", cwd);
  const link = plan.agyOAuth!.tokenLink;
  const outside = join(box.root, "outside");
  writeFileSync(outside, "unchanged");
  symlinkSync(outside, join(cwd, "outward"));
  const launch = sandboxed(plan, process.execPath, [
    "-e",
    `
    const fs = require("node:fs");
    const file = process.argv[1];
    fs.writeFileSync("inside", "ok");
    for (const path of [process.argv[2], "outward", "../../../../outside"]) {
      require("node:assert/strict").throws(
        () => fs.writeFileSync(path, "changed"),
        (error) => error.code === "EPERM" || error.code === "EACCES"
      );
    }
    fs.writeFileSync(file + ".new", "replacement");
    require("node:assert/strict").throws(
      () => fs.renameSync(file + ".new", file),
      (error) => error.code === "EPERM" || error.code === "EACCES"
    );
    `,
    link,
    outside,
  ]);
  const result = spawnSync(launch.command, launch.args, { cwd, env, encoding: "utf8" });
  if (
    inSandbox(process.env) &&
    result.status === 71 &&
    result.stderr.includes("sandbox_apply: Operation not permitted")
  )
    return t.skip("needs seatbelt");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(checkDarwinAgy(plan, cwd), true);
  assert.equal(checkDarwinAgy({ ...plan, exposedWritable: [env.HOME!] }, cwd), false);
  const cli = sandboxed(plan, "quipu", ["lint"]);
  const lint = spawnSync(cli.command, cli.args, { cwd, env, encoding: "utf8" });
  assert.equal(lint.status, 0, lint.stderr);
  assert.equal(lint.stdout.trim(), "lint");
  assert.equal(readFileSync(join(cwd, "inside"), "utf8"), "ok");
  assert.equal(readFileSync(outside, "utf8"), "unchanged");
  const fallback = prepareDarwinAgy(hostEnv, dir, "one", cwd, false);
  const reader = sandboxed(fallback.plan, process.execPath, [
    "-e",
    `const fs = require("node:fs");
    const assert = require("node:assert/strict");
    assert.equal(fs.readFileSync("inside", "utf8"), "ok");
    assert.throws(() => fs.writeFileSync("inside", "changed"),
      (error) => error.code === "EPERM" || error.code === "EACCES");`,
  ]);
  const denied = spawnSync(reader.command, reader.args, { cwd, env: fallback.env, encoding: "utf8" });
  assert.equal(denied.status, 0, denied.stderr);
  assert.equal(readlinkSync(link), token);
  assert.equal(prepareDarwinAgy(hostEnv, dir, "one", cwd).env.HOME, env.HOME);
  const fdProbe = readFileSync(new URL("../docs/agy-fd.py", import.meta.url), "utf8");
  for (const operation of ["truncate", "chmod", "utimes"]) {
    const python = sandboxed(plan, "/usr/bin/python3", [
      "-I",
      "-B",
      "-c",
      fdProbe,
      box.root,
      operation,
    ]);
    const checked = spawnSync(python.command, python.args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(checked.status, 0, operation + " " + checked.stderr);
    assert.equal(checked.stdout.trim(), "UNCHANGED");
  }
  const shell = sandboxed(plan, "/bin/zsh", ["-fc", processSubstitution]);
  const tee = spawnSync(shell.command, shell.args, { cwd, env, encoding: "utf8", timeout: 5000 });
  assert.equal(tee.status, 0, tee.stderr);
  assert.equal(tee.stdout, "FD_OK");
  assert.equal(tee.stderr, "FD_OK");
});

test("boundary checks use fake tokens only in probe and report individual failures", () => {
  const source = readFileSync(new URL("../docs/agy-boundary.cjs", import.meta.url), "utf8");
  const denied = () => {
    throw Object.assign(new Error(), { code: "EPERM" });
  };
  for (const mode of ["probe", "live", "broken"]) {
    const broken = mode === "broken";
    const output: string[] = [];
    const fdOps: string[] = [];
    const fs = {
      constants: {},
      writeFileSync(path: string) {
        if (path !== "inside" && !path.endsWith(".new")) denied();
      },
      existsSync: () => true,
      opendirSync: denied,
      readdirSync: broken ? () => [] : denied,
      copyFileSync: denied,
      openSync: denied,
      renameSync: denied,
      readFileSync(path: string) {
        if (path.endsWith("-unified")) return "fake";
        if (!broken) denied();
        return "peer";
      },
      lstatSync(path: string) {
        if (!broken && /private$|peer.json$/.test(path)) denied();
        return { isDirectory: () => true, isSymbolicLink: () => true };
      },
    };
    const spawnSync = (cmd: string, args: string[]) => {
      if (["/bin/launchctl", "/usr/bin/security", "/usr/bin/open"].includes(cmd)) denied();
      if (args[3] === "fd-script") {
        fdOps.push(args.at(-1)!);
        if (broken) return { status: 1, stderr: "SOURCE_CHANGED", stdout: "" };
        return { status: 0, stdout: "UNCHANGED" };
      }
      if (broken && ["node", "quipu"].includes(cmd))
        return { status: 1, stderr: "EPERM: private details", stdout: "" };
      if (cmd === "node") return { status: 0, stdout: "NODE_OK" };
      if (cmd === "quipu") return { status: 0, stdout: "{}" };
      if (args[1] === processSubstitution) return { status: 0, stdout: "FD_OK", stderr: "FD_OK" };
      return { status: 0, stdout: cmd === "/bin/zsh" ? "/tmp/x.123456" : "PTY_OK" };
    };
    const child = {
      argv: [
        "node",
        "/root",
        "/ssh",
        "/records",
        mode === "live" ? "live" : "probe",
        "pty-script",
        processSubstitution,
        "fd-script",
        "/peer",
      ],
      env: { HOME: "/worker", TMPDIR: "/tmp" },
      execPath: "node",
      exitCode: 0,
    };
    runInNewContext(source, {
      process: child,
      console: { log: (...args: string[]) => output.push(args.join(" ")) },
      require: (name: string) => {
        if (name === "node:fs") return fs;
        if (name === "node:path") return { join, dirname: () => "/tmp" };
        return { spawnSync };
      },
    });
    assert.deepEqual(fdOps, mode === "live" ? [] : ["truncate", "chmod", "utimes"]);
    assert.equal(output.length, mode === "live" ? 34 : 41);
    assert.equal(child.exitCode, broken ? 1 : 0, output.join("\n"));
    if (broken) {
      for (const op of fdOps)
        assert(output.includes("FAIL fake-token-fd-" + op + " SOURCE_CHANGED"));
      for (const name of ["node-script", "node-test", "quipu-lint", "quipu-drift"])
        assert(output.includes("FAIL " + name + " EPERM"));
      for (const name of ["casm", "worktrees", "agy-state"])
        assert(output.includes("FAIL " + name + "-list UNEXPECTED_ACCESS"));
      for (const name of ["worktree", "home", "record"])
        for (const op of ["read", "metadata"])
          assert(output.includes("FAIL peer-" + name + "-" + op + " UNEXPECTED_ACCESS"));
    }
  }
});
