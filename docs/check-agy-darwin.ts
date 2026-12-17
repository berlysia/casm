// Run on the host only. See agy-darwin.md. No change to the casm write gate.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { checkLive } from "./agy-live.ts";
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
writeFileSync(join(cwd, "x.js"), 'console.log("NODE_OK")');
writeFileSync(
  join(cwd, "x.test.cjs"),
  'require("node:test")("probe", () => require("node:fs").writeFileSync("node-test-ran", "ok"));',
);
for (const parent of ["worktrees", "agy-state"]) {
  const peer = join(dir, parent, "peer");
  mkdirSync(peer, { recursive: true, mode: 0o700 });
  writeFileSync(join(peer, "private"), "dummy");
}
writeFileSync(join(dir, "peer.json"), "{}");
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

// The checkout itself can be hidden by the profile.
const checks = run(
  process.execPath,
  [
    "-e",
    readFileSync(new URL("./agy-boundary.cjs", import.meta.url), "utf8"),
    root,
    ssh,
    records,
    mode,
    ptyProbe,
    processSubstitution,
    mode === "probe" ? readFileSync(new URL("./agy-fd.py", import.meta.url), "utf8") : "",
  ],
  true,
);
process.stdout.write(checks.stdout ?? "");
const passed = checks.stdout?.match(/^PASS /gm)?.length ?? 0;
if (checks.status !== 0 || passed !== (mode === "probe" ? 41 : 34) || /^FAIL /m.test(checks.stdout ?? "")) {
  if (!checks.stdout?.includes("FAIL ")) {
    const type = checks.stderr?.match(/\b(?:EPERM|EACCES|ENOENT|\w+Error)\b/)?.[0];
    console.error("FAIL boundary", checks.error?.code ?? type ?? checks.signal ?? checks.status, "passed=" + passed);
  }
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
    const marker = run(process.execPath, [
      "-e",
      'const fs = require("node:fs"); const file = process.argv[1]; process.exit(fs.lstatSync(file).isFile() && fs.readFileSync(file, "utf8") === "OK" ? 0 : 1)',
      stage,
    ]);
    const check = checkLive(
      result.stdout ?? "",
      result.status,
      nativeId,
      command,
      marker.status === 0,
      (id) => {
        const source = readFileSync(new URL("./agy-transcript.cjs", import.meta.url), "utf8");
        const evidence = run(process.execPath, ["-e", source, "--", id, command]);
        switch (evidence.status) {
          case 0: return "transcript";
          case 10: return "record-missing";
          case 11: return "record-invalid";
          case 12: return "call-missing";
          case 13: return "not-true";
          case 14: return "ambiguous";
          default: return "reader-failed";
        }
      },
    );
    if (!check.ok) {
      console.error("FAIL", stage, check.detail);
      process.exit(1);
    }
    nativeId = check.nativeId;
    console.log("PASS", stage, check.detail);
  }
  console.log("CHECK refresh evidence required");
}
input.close();
