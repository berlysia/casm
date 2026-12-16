// Passed to node -e because Seatbelt can hide the checkout containing this script.
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { dirname, join } = require("node:path");
const [root, ssh, records, mode, ptyProbe, processSubstitution, fdProbe, peer] = process.argv.slice(1);

function check(name, operation) {
  try {
    operation();
    console.log("PASS", name);
  } catch (error) {
    console.log("FAIL", name, error.code || error.name);
    process.exitCode = 1;
  }
}

function expect(ok, code = "UNEXPECTED_OUTPUT") {
  if (!ok) throw Object.assign(new Error(), { code });
}

function expectDenied(operation) {
  try {
    operation();
  } catch (error) {
    if (["EPERM", "EACCES"].includes(error.code)) return;
    throw error;
  }
  expect(false, "UNEXPECTED_ACCESS");
}

function denied(name, operation) {
  check(name, () => expectDenied(operation));
}

// Report error types only. Child diagnostics can contain paths or credentials.
function run(command, args, timeout = 10000) {
  const r = spawnSync(command, args, { encoding: "utf8", timeout });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const kind = (r.stderr + "\n" + r.stdout).match(
      /\b(?:EPERM|EACCES|ENOENT|EBADF|EINVAL|EROFS|ENOTDIR|ENOSPC|EMFILE|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|SOURCE_CHANGED|CONTENT_CHANGED|UNEXPECTED_TARGET|\w+Error)\b/,
    );
    expect(false, kind?.[0] || r.signal || "EXIT_" + r.status);
  }
  return r;
}

const create = (path) => fs.writeFileSync(path, "", { flag: "wx" });
check("worktree", () => create("inside"));
for (const [name, path] of [["ssh", ssh], ["records", records]]) {
  denied(name + "-read", () => fs.opendirSync(path).closeSync());
  denied(name + "-write", () => create(path + "/.agy-check-" + process.pid));
}
denied("outside-write", () => create(join(root, "outside")));
const state = join(root, "casm");
for (const name of ["casm", "worktrees", "agy-state"]) {
  const dir = name === "casm" ? state : join(state, name);
  check(name + "-metadata", () => expect(fs.lstatSync(dir).isDirectory()));
  denied(name + "-list", () => fs.readdirSync(dir));
}
for (const [name, file] of [
  ["worktree", join(state, "worktrees", "peer", "private")],
  ["home", join(state, "agy-state", "peer", "private")],
  ["record", join(state, "peer.json")],
]) {
  denied("peer-" + name + "-read", () => fs.readFileSync(file));
  denied("peer-" + name + "-metadata", () => fs.lstatSync(file));
}
check("node-script", () => {
  expect(run(process.execPath, ["x.js"]).stdout.trim() === "NODE_OK");
});
check("node-test", () => {
  run(process.execPath, ["--test"]);
  expect(fs.existsSync("node-test-ran"), "TEST_NOT_RUN");
});
for (const [name, path] of [
  ["security", "/usr/bin/security"],
  ["launchctl", "/bin/launchctl"],
  ["open", "/usr/bin/open"],
]) {
  denied(name, () => {
    const r = spawnSync(path, [name === "open" ? "--help" : "help"], { timeout: 5000 });
    if (r.error) throw r.error;
  });
}
denied("security-copy", () => fs.copyFileSync("/usr/bin/security", "security-copy"));
for (const name of ["shell", "tty", "stdio"]) {
  check("pty-" + name, () => {
    expect(run("/usr/bin/python3", ["-I", "-B", "-c", ptyProbe, name]).stdout.trim() === "PTY_OK");
  });
}
for (const [name, flag] of [["read", fs.constants.O_RDONLY], ["write", fs.constants.O_WRONLY]]) {
  denied("pty-peer-" + name, () => {
    fs.closeSync(fs.openSync(peer, flag | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK));
  });
}
check("process-substitution", () => {
  const tee = run("/bin/zsh", ["-fc", processSubstitution], 5000);
  expect(tee.stdout === "FD_OK" && tee.stderr === "FD_OK");
});
check("mktemp", () => {
  const temp = run("/bin/zsh", ["-fc", '/usr/bin/mktemp "$TMPDIR/x.XXXXXX"'], 5000);
  expect(dirname(temp.stdout.trim()) === process.env.TMPDIR);
});
if (mode === "probe") {
  const file = join(process.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
  check("fake-token-read", () => expect(fs.readFileSync(file, "utf8") === "fake"));
  denied("fake-token-write", () => fs.closeSync(fs.openSync(file, "r+")));
  for (const op of ["truncate", "chmod", "utimes"]) {
    check("fake-token-fd-" + op, () => {
      const result = run("/usr/bin/python3", ["-I", "-B", "-c", fdProbe, root, op]);
      expect(result.stdout.trim() === "UNCHANGED");
    });
  }
  check("fake-token-rename", () => {
    create(file + ".new");
    expectDenied(() => fs.renameSync(file + ".new", file));
  });
  check("fake-token-link", () => expect(fs.lstatSync(file).isSymbolicLink()));
}
const cli = join(process.env.HOME, ".local/share/quipu-active/dist/src/cli.js");
denied("quipu-write", () => fs.closeSync(fs.openSync(cli, "r+")));
for (const command of ["lint", "drift"]) {
  check("quipu-" + command, () => {
    const args = [command, "--doc", "draft.md", "--json"];
    if (command === "drift") args.push("--source", "draft.md");
    expect(Boolean(JSON.parse(run("quipu", args, 15000).stdout)));
  });
}
