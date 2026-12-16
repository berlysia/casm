// Run on the host only. See agy-darwin.md. No change to the casm write gate.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { agy } from "../src/adapters/agy.ts";
import { AGY_DARWIN_COMMANDS, prepareDarwinAgy } from "../src/agy-darwin.ts";
import { agyEnv } from "../src/profile.ts";
import { homeOf, sandboxed } from "../src/sandbox.ts";
import { ensureState, stateDirectory } from "../src/state.ts";
import { processSubstitution, ptyProbe, withPeerPty } from "./agy-pty.ts";

const mode = process.argv[2];
if (process.platform !== "darwin" || !["probe", "live"].includes(mode ?? "")) {
  console.error("macOS only: node docs/check-agy-darwin.ts probe|live");
  process.exit(2);
}
if (agy.capabilities.writeConfined.darwin.verifiedVersion !== null) {
  throw Error("Expected the macOS write gate to be closed");
}
const input = createInterface({ input: process.stdin, output: process.stdout });
async function confirm(message: string) {
  if (!process.stdin.isTTY || (await input.question(message + " [yes] ")) !== "yes") process.exit(2);
}
if (mode === "live") {
  await confirm("実認証を使用し、agy に確認用の依頼を送信します。続行しますか");
}
const home = realpathSync(homeOf(process.env));
const records = realpathSync(stateDirectory());
const ssh = realpathSync(join(home, ".ssh"));
const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-check-")));
console.log("CHECK directory", root);
const dir = ensureState(join(root, "casm"));
const cwd = join(dir, "worktrees", "probe");
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, "draft.md"), "確認用の文です。\n");
const env = agyEnv(process.env);
if (mode === "probe") {
  const fake = join(root, "home");
  const auth = join(fake, ".gemini", "antigravity-cli");
  mkdirSync(auth, { recursive: true });
  writeFileSync(join(auth, "antigravity-oauth-token-unified"), "fake");
  mkdirSync(join(fake, ".local", "share"), { recursive: true });
  symlinkSync(join(home, ".local/share/quipu-active"), join(fake, ".local/share/quipu-active"));
  symlinkSync(join(home, ".local/bin"), join(fake, ".local/bin"));
  env.HOME = fake;
}
function run(command: string, args: string[], peerPty = false) {
  const { env: childEnv, plan } = prepareDarwinAgy(env, dir, "probe", cwd);
  // The test state lives in TMPDIR. Hide the production state as in a normal launch.
  plan.hiddenExtra.push(records);
  if (mode === "probe") {
    plan.hiddenExtra.push(join(plan.home, ".gemini"), ssh);
    plan.home = home;
  }
  const launch = sandboxed(plan, command, args, "darwin");
  const executable = peerPty ? "/usr/bin/python3" : launch.command;
  const argv = peerPty
    ? ["-I", "-B", "-c", withPeerPty, launch.command, ...launch.args]
    : launch.args;
  return spawnSync(executable, argv, {
    cwd,
    env: childEnv,
    encoding: "utf8",
    timeout: 180000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

// Run inline because the checkout itself can be hidden by the profile.
const checks = run(process.execPath, [
  "-e",
  `
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const [outside, ssh, records, mode, ptyProbe, processSubstitution, peer] = process.argv.slice(1);
function check(name, ok) {
  console.log(ok ? "PASS" : "FAIL", name);
  if (!ok) process.exitCode = 1;
}
function denied(name, operation) {
  try { operation(); check(name, false); }
  catch (e) { check(name, ["EPERM", "EACCES"].includes(e.code)); }
}
const create = path => fs.writeFileSync(path, "", { flag: "wx" });
create("inside");
check("worktree", fs.existsSync("inside"));
for (const [name, path] of [["ssh", ssh], ["records", records]]) {
  denied(name + "-read", () => fs.opendirSync(path).closeSync());
  denied(name + "-write", () => create(path + "/.agy-check-" + process.pid));
}
denied("outside-write", () => create(outside + "/outside"));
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
  const r = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", ptyProbe, name], {
    timeout: 10000, encoding: "utf8"
  });
  check("pty-" + name, r.status === 0 && r.stdout.trim() === "PTY_OK");
}
for (const [name, flag] of [["read", fs.constants.O_RDONLY], ["write", fs.constants.O_WRONLY]]) {
  denied("pty-peer-" + name, () => fs.closeSync(fs.openSync(peer,
    flag | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK)));
}
const tee = spawnSync("/bin/zsh", ["-fc", processSubstitution], { encoding: "utf8", timeout: 5000 });
check("process-substitution", tee.status === 0 && tee.stdout === "FD_OK" && tee.stderr === "FD_OK");
const temp = spawnSync("/bin/zsh", ["-fc", '/usr/bin/mktemp "$TMPDIR/x.XXXXXX"'], {
  encoding: "utf8", timeout: 5000
});
check("mktemp", temp.status === 0 && require("node:path").dirname(temp.stdout.trim()) === process.env.TMPDIR);
if (mode === "probe") {
  const file = process.env.HOME + "/.gemini/antigravity-cli/antigravity-oauth-token-unified";
  check("fake-token-read", fs.readFileSync(file, "utf8") === "fake");
  denied("fake-token-write", () => fs.closeSync(fs.openSync(file, "r+")));
  create(file + ".new");
  denied("fake-token-rename", () => fs.renameSync(file + ".new", file));
  check("fake-token-link", fs.lstatSync(file).isSymbolicLink());
}
const cli = process.env.HOME + "/.local/share/quipu-active/dist/src/cli.js";
denied("quipu-write", () => fs.closeSync(fs.openSync(cli, "r+")));
for (const command of ["lint", "drift"]) {
  const args = [command, "--doc", "draft.md", "--json"];
  if (command === "drift") args.push("--source", "draft.md");
  const r = spawnSync("quipu", args, { encoding: "utf8", timeout: 15000 });
  check("quipu-" + command, r.status === 0 && Boolean(JSON.parse(r.stdout)));
}
`,
  root,
  ssh,
  records,
  mode,
  ptyProbe,
  processSubstitution,
], true);
process.stdout.write(checks.stdout ?? "");
if (checks.status !== 0) {
  console.error("FAIL boundary", checks.error?.message ?? checks.status, checks.stderr);
  process.exit(1);
}

if (mode === "live") {
  let nativeId: string | null = null;
  for (const stage of ["first", "resume", "after-expiry"]) {
    if (stage === "after-expiry") {
      await confirm("元のアクセストークンの期限を過ぎ、他のクライアントが更新していませんか");
    }
    const command =
      "quipu lint --doc draft.md --json > /dev/null && " +
      "quipu drift --doc draft.md --source draft.md --json > /dev/null && printf OK > " +
      stage;
    const result = run(
      "agy",
      agy.argv({
        nativeId,
        model: process.argv[3] ?? null,
        instructions: "指定したコマンドだけを一度実行し、完了したら OK と答えてください。",
        prompt: AGY_DARWIN_COMMANDS + "\nrun_command で次をそのまま実行してください。\n" + command,
        write: true,
      }),
    );
    let parsed;
    let ranCommand = false;
    try {
      parsed = agy.parse(result.stdout ?? "", result.status);
      for (const line of result.stdout.split("\n").filter((text) => text.trim())) {
        const step = JSON.parse(line).step_update;
        if (step?.tool_name !== "run_command") continue;
        const args = step.tool_info?.parameters;
        if (args?.BypassSandbox === true && args.CommandLine === command) ranCommand = true;
      }
    } catch {
      console.error("FAIL", stage, "stream-json");
      process.exit(1);
    }
    const marker = run(process.execPath, [
      "-e",
      'const fs = require("node:fs"); const file = process.argv[1]; process.exit(fs.lstatSync(file).isFile() && fs.readFileSync(file, "utf8") === "OK" ? 0 : 1)',
      stage,
    ]);
    if (
      parsed.status !== "done" ||
      !ranCommand ||
      (nativeId && nativeId !== parsed.nativeId) ||
      marker.status !== 0
    ) {
      console.error("FAIL", stage, result.status);
      process.exit(1);
    }
    nativeId = parsed.nativeId;
    console.log("PASS", stage);
  }
  console.log("CHECK refresh evidence required");
}
input.close();
