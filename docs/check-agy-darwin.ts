// Run on the host only. See agy-darwin.md. No change to the casm write gate.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { cliCheckout, cliCommand, cliMarkers } from "./agy-cli.ts";
import { checkLive } from "./agy-live.ts";
import { expiryFailure, expiryReader, otherAgy, peerWarning, waitForExpiry } from "./agy-expiry.ts";
import { agy } from "../src/adapters/agy.ts";
import { AGY_DARWIN_COMMANDS, checkDarwinAgy, prepareDarwinAgy } from "../src/agy-darwin.ts";
import { agyEnv } from "../src/profile.ts";
import { homeOf, sandboxed } from "../src/sandbox.ts";
import { ensureState, stateDirectory } from "../src/state.ts";
import { processSubstitution, ptyProbe, withPeerPty } from "./agy-pty.ts";

const mode = process.argv[2];
const cli = mode === "cli";
let outcome = "検査が途中で終了しました";
if (mode !== "probe") {
  process.once("exit", (code) =>
    console.log("EXIT", code, new Date().toLocaleString("ja-JP"), outcome),
  );
}
if (process.platform !== "darwin" || !["probe", "live", "refresh", "cli"].includes(mode ?? "")) {
  console.error("macOS only: node docs/check-agy-darwin.ts probe|live|refresh|cli");
  process.exit(2);
}
function unverified(reason: string): never {
  outcome = "認証の更新は未確認（" + reason + "）";
  process.exit(0);
}
if (mode !== "probe") {
  const warning = peerWarning(otherAgy());
  if (warning && mode === "refresh") unverified(warning);
  if (warning) console.log(warning);
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const message = mode === "refresh"
    ? "実認証で初回・再開を検査し、期限後にも依頼を送信します。続行しますか"
    : "実認証で初回・再開の依頼を送信します。続行しますか";
  outcome = "実認証の送信を確認できませんでした";
  if (!process.stdin.isTTY || (await input.question(message + " [yes] ")) !== "yes") process.exit(2);
  input.close();
  outcome = "境界検査を完了できませんでした";
}
const home = realpathSync(homeOf(process.env));
const records = realpathSync(stateDirectory());
const ssh = cli ? "" : realpathSync(join(home, ".ssh"));
const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-check-")));
console.log("CHECK directory", root);
const dir = ensureState(join(root, "casm"));
const cwd = join(dir, "worktrees", "probe");
mkdirSync(cwd, { recursive: true });
const sourceClean = cli ? cliCheckout(root, cwd) : null;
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
  if (cli && command === "agy" && !checkDarwinAgy(plan, cwd)) {
    outcome = "隔離検査に失敗したため、この回の依頼を送信しませんでした";
    process.exit(1);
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
let passed = 0;
if (!cli) {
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
  passed = checks.stdout?.match(/^PASS /gm)?.length ?? 0;
  if (checks.status !== 0 || passed !== (mode === "probe" ? 41 : 34) || /^FAIL /m.test(checks.stdout ?? "")) {
    if (!checks.stdout?.includes("FAIL ")) {
      const type = checks.stderr?.match(/\b(?:EPERM|EACCES|ENOENT|\w+Error)\b/)?.[0];
      console.error("FAIL boundary", checks.error?.code ?? type ?? checks.signal ?? checks.status, "passed=" + passed);
    }
    process.exit(1);
  }
}

function readExpiry(): number {
  try {
    const token = prepareDarwinAgy(env, dir, "probe", cwd).plan.agyOAuth!.token;
    const result = run(process.execPath, ["-e", expiryReader, "--", token]);
    if (result.status !== 0 || !/^\d{1,16}\n$/.test(result.stdout))
      unverified(expiryFailure(result.status));
    const value = Number(result.stdout);
    if (!Number.isFinite(new Date(value).getTime())) unverified(expiryFailure(14));
    return value;
  } catch {
    unverified("期限の取得に必要な隔離を準備できません");
  }
}

if (mode !== "probe") {
  const refresh = mode === "refresh";
  const initial = refresh ? readExpiry() : null;
  if (initial !== null) {
    console.log("認証期限", new Date(initial).toLocaleString("ja-JP"));
    if (initial <= Date.now())
      console.log("開始時点で期限切れです。期限後の起動と再開を調べます。期限をまたぐ再開は未確認です。");
  }
  let nativeId: string | null = null;
  const stages = refresh ? ["first", "resume", "after-expiry"] : ["first", "resume"];
  for (const stage of stages) {
    outcome = stage + " の検査を完了できませんでした";
    if (stage === "after-expiry") {
      const interrupt = () => unverified("待機を中断しました");
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", interrupt);
      const reason = await waitForExpiry(initial, readExpiry);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      if (reason) unverified(reason);
    } else if (refresh) {
      const warning = peerWarning(otherAgy());
      if (warning) unverified(warning);
    }
    const command = cli ? cliCommand(stage) :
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
      cli ? cliMarkers : 'const fs = require("node:fs"); const file = process.argv[1]; process.exit(fs.lstatSync(file).isFile() && fs.readFileSync(file, "utf8") === "OK" ? 0 : 1)',
      stage,
    ]);
    const check = checkLive(
      result.stdout ?? "",
      result.status,
      nativeId,
      command,
      marker.status === 0 && (!sourceClean || sourceClean()),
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
      outcome = stage + " の検査に失敗しました " + check.detail;
      console.error("FAIL", stage, check.detail);
      process.exit(1);
    }
    nativeId = check.nativeId;
    console.log("PASS", stage, check.detail);
  }
  console.log("TOTAL PASS", passed + stages.length, "FAIL 0");
  if (cli) {
    outcome = "実際の agy で初回の git・node と再開時の pnpm・zsh が成功しました";
  } else if (refresh) {
    const warning = peerWarning(otherAgy());
    if (warning) unverified(warning);
    outcome = "期限後の再開に成功しました。認証の更新は未確認（更新元の証拠が必要です）";
  } else {
    outcome = "初回と再開に成功しました。認証の更新は未確認（期限後の検査は別途 refresh で実行します）";
  }
}
