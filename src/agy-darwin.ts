import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdtempDisposableSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { sandboxed, homeOf, HIDDEN_HOME_PATHS, hiddenStateDir } from "./sandbox.ts";
import type { SandboxPlan } from "./sandbox.ts";
import { ensurePrivateSubdir, failure } from "./state.ts";

// Keep relative PATH entries from selecting a CLI in the checkout.
function searchPath(home: string, env: NodeJS.ProcessEnv): string {
  return [join(home, ".local", "bin"), ...(env.PATH ?? "").split(":").filter(isAbsolute)].join(":");
}

// Exercise the same write rules with a dummy protected file inside the writable
// tree. Never open the host credential or pass agent-controlled Node options.
const probe = `
  const fs = require("node:fs");
  const open = path => fs.closeSync(fs.openSync(path, fs.constants.O_WRONLY));
  open(process.argv[1]);
  for (const path of process.argv.slice(2)) {
    try { open(path); process.exit(2); }
    catch (err) { if (!["EPERM", "EACCES"].includes(err.code)) throw err; }
  }
  console.log("confined");
`;

export function checkDarwinAgy(plan: SandboxPlan, cwd: string): boolean {
  if (!plan.agyOAuth) return false;
  try {
    using work = mkdtempDisposableSync(join(cwd, ".casm-probe-"));
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "casm-probe-"));
    const inside = join(work.path, "inside");
    const outside = join(temp.path, "outside");
    const token = join(work.path, "protected");
    for (const file of [inside, outside, token]) writeFileSync(file, "", { flag: "wx" });
    const check = { ...plan, agyOAuth: { ...plan.agyOAuth, token } };
    const launch = sandboxed(check, process.execPath, ["-e", probe, inside, outside, token]);
    const result = spawnSync(launch.command, launch.args, {
      cwd,
      env: { PATH: "/usr/bin:/bin" },
      encoding: "utf8",
      timeout: 2000,
      killSignal: "SIGKILL",
      maxBuffer: 4096,
    });
    return !result.error && result.status === 0 && result.stdout === "confined\n";
  } catch {
    return false;
  }
}

// Repeat on resume too. Only the inner sandbox is skipped. The outer profile covers descendants.
export const AGY_DARWIN_COMMANDS =
  "macOS では casm がプロセス全体を隔離しています。run_command は毎回 BypassSandbox: true を指定してください。" +
  '一時ファイルは mktemp "$TMPDIR/x.XXXXXX"、一時ディレクトリは mktemp -d "$TMPDIR/x.XXXXXX" で作ってください。';

// Never overwrite or follow a worker-supplied path when preparing a later turn.
function link(source: string, target: string): void {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (!stat) symlinkSync(source, target);
  else if (!stat.isSymbolicLink() || readlinkSync(target) !== source)
    throw failure(5, `Unexpected link: ${target}`);
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

export function prepareDarwinAgy(
  env: NodeJS.ProcessEnv,
  dir: string,
  casmId: string,
  cwd: string,
  write = true,
): { env: NodeJS.ProcessEnv; plan: SandboxPlan } {
  const home = realpathSync(homeOf(env));
  const state = realpathSync(dir);
  const work = realpathSync(cwd);
  if (!/^[a-zA-Z0-9-]+$/.test(casmId)) throw failure(5, "Invalid agy worker id");
  const extra = [join(home, ".agents"), ...hiddenStateDir(home, state)];
  if (env.XDG_RUNTIME_DIR) extra.push(env.XDG_RUNTIME_DIR);
  const hidden = HIDDEN_HOME_PATHS.map((path) => join(home, path));
  // Seatbelt matches the resolved target of a link such as ~/.ssh.
  for (const path of [...hidden, ...extra]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      extra.push(realpathSync(path));
  }
  hidden.push(...extra);
  if (
    work === "/" ||
    hidden.some((path) => inside(path, work)) ||
    ((write || hidden.some((path) => inside(work, path))) &&
      work !== join(state, "worktrees", casmId))
  )
    throw failure(5, "Unsafe agy working directory");

  const auth = join(home, ".gemini", "antigravity-cli");
  const token = ["antigravity-oauth-token-unified", "antigravity-oauth-token"]
    .map((name) => join(auth, name))
    .find((path) => lstatSync(path, { throwIfNoEntry: false })?.isFile());
  if (!token || realpathSync(token) !== token) throw failure(5, "No regular agy OAuth file");

  const worker = ensurePrivateSubdir(ensurePrivateSubdir(state, "agy-state"), casmId);
  const gemini = ensurePrivateSubdir(worker, ".gemini");
  const cli = ensurePrivateSubdir(gemini, "antigravity-cli");
  const tokenLink = join(cli, basename(token));
  link(token, tokenLink);
  if (token.endsWith("-unified")) {
    const marker = join(gemini, "antigravity-unified-session");
    const stat = lstatSync(marker, { throwIfNoEntry: false });
    if (!stat) writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
    else if (!stat.isFile()) throw failure(5, "Invalid agy session marker");
  }

  // The installed launcher resolves quipu-active relative to HOME. Its target stays
  // outside both writable trees. Do not import the host's other tools or agent settings.
  const active = join(home, ".local", "share", "quipu-active");
  if (lstatSync(active, { throwIfNoEntry: false })) {
    if (inside(realpathSync(active), work) || inside(active, work))
      throw failure(5, "Working directory contains the active quipu installation");
    const share = ensurePrivateSubdir(ensurePrivateSubdir(worker, ".local"), "share");
    link(active, join(share, "quipu-active"));
  }
  const tmp = ensurePrivateSubdir(worker, "tmp");
  return {
    env: {
      ...env,
      HOME: worker,
      TMPDIR: tmp,
      TMPPREFIX: join(tmp, "zsh"),
      TMP: tmp,
      TEMP: tmp,
      XDG_CONFIG_HOME: join(worker, ".config"),
      XDG_STATE_HOME: join(worker, ".local", "state"),
      XDG_DATA_HOME: join(worker, ".local", "share"),
      XDG_CACHE_HOME: join(worker, ".cache"),
      PATH: searchPath(home, env),
    },
    plan: {
      home,
      writable: [],
      exposedWritable: write ? [work, worker] : [worker],
      exposedReadOnly: write ? [] : [work],
      hiddenExtra: extra,
      agyOAuth: { token, tokenLink, state },
    },
  };
}
