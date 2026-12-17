// OS sandbox for agents without one of their own (opencode). Everything is readable except the
// credential places below, which appear empty; only the worktree, the temp dir and the agent's own
// state directories are writable; the network stays open (the provider and the web are allowed).
import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { failure } from "./state.ts";

// Relative to $HOME. Directories get an empty tmpfs (Linux) or a read deny (macOS); files get
// /dev/null bound over them. Other people's sessions (casm records, agent-board) are hidden too:
// a worker gets board entries only through the digest casm prepends.
export const HIDDEN_HOME_PATHS = [
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".kube",
  ".docker",
  ".claude",
  ".codex",
  ".gemini",
  ".password-store",
  ".config/gh",
  ".config/gcloud",
  ".config/op",
  ".config/git/credentials",
  ".local/share/keyrings",
  ".local/share/agent-board",
  ".local/state/casm",
  ".local/state/pedum",
  ".netrc",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
];

// The casm state directory holds every worker's records and project ledgers. HIDDEN_HOME_PATHS
// covers the default place; a custom XDG_STATE_HOME puts it elsewhere, so it is hidden by path.
export function hiddenStateDir(home: string, dir: string): string[] {
  const parent = dirname(dir);
  if (!["casm", "pedum"].includes(basename(dir))) return [dir];
  if (parent === join(home, ".local", "state")) return [];
  return [join(parent, "casm"), join(parent, "pedum")];
}

export type BindMount = { source: string; target: string; readonly?: boolean };
export type SandboxPlan = {
  home: string;
  // Writable directories (created before the sandbox starts).
  writable: string[];
  // Paths inside a hidden directory that must stay visible (the worker's worktree, its config).
  exposedReadOnly: string[];
  exposedWritable: string[];
  // Absolute paths hidden in addition to HIDDEN_HOME_PATHS (XDG_RUNTIME_DIR: ssh and gpg agents).
  hiddenExtra: string[];
  // Explicit source->target bind overlays applied in order after base hides and exposes.
  mounts?: readonly BindMount[];
  // macOS agy uses private temp storage and one exception under .gemini.
  agyOAuth?: { token: string; tokenLink: string; state: string };
};
export type Launch = { command: string; args: string[] };

export function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME || homedir();
}
function dataHome(env: NodeJS.ProcessEnv): string {
  return env.XDG_DATA_HOME || join(homeOf(env), ".local", "share");
}
function cacheHome(env: NodeJS.ProcessEnv): string {
  return env.XDG_CACHE_HOME || join(homeOf(env), ".cache");
}
function stateHome(env: NodeJS.ProcessEnv): string {
  return env.XDG_STATE_HOME || join(homeOf(env), ".local", "state");
}
// opencode keeps its stored auth and sessions under these; they must stay writable.
export function opencodeStateDirs(env: NodeJS.ProcessEnv): string[] {
  return [
    join(dataHome(env), "opencode"),
    join(cacheHome(env), "opencode"),
    join(stateHome(env), "opencode"),
  ];
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function hiddenPaths(plan: SandboxPlan): string[] {
  return [...HIDDEN_HOME_PATHS.map((relative) => join(plan.home, relative)), ...plan.hiddenExtra];
}
export function bwrapArgs(plan: SandboxPlan, argv: string[], command: string): string[] {
  const args = [
    "--die-with-parent",
    "--new-session",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
  ];
  for (const path of hiddenPaths(plan)) {
    if (!existsSync(path)) continue;
    if (isDirectory(path)) args.push("--tmpfs", path);
    else args.push("--ro-bind", "/dev/null", path);
  }
  // Later mounts sit on top of the hidden ones, so the worktree and config stay reachable.
  for (const path of plan.exposedReadOnly) args.push("--ro-bind", path, path);
  for (const path of [...plan.writable, ...plan.exposedWritable]) args.push("--bind", path, path);
  for (const mount of plan.mounts ?? [])
    args.push(mount.readonly ? "--ro-bind" : "--bind", mount.source, mount.target);
  return [...args, "--", command, ...argv];
}

function overlapsPath(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function agySandboxPlan(
  home: string,
  dir: string,
  agyStateDir: string,
  cwd: string,
  write: boolean,
  env: NodeJS.ProcessEnv,
): SandboxPlan {
  const agyHome = join(home, ".gemini", "antigravity-cli");
  const oauthToken = join(agyHome, "antigravity-oauth-token");
  const worktreesDir = join(dir, "worktrees");
  const hiddenExtra = [
    join(home, ".agents"),
    ...(env.XDG_RUNTIME_DIR ? [env.XDG_RUNTIME_DIR] : []),
    ...hiddenStateDir(home, dir),
  ];
  const hidden = [...HIDDEN_HOME_PATHS.map((relative) => join(home, relative)), ...hiddenExtra];
  const inWorktrees = cwd === worktreesDir || cwd.startsWith(`${worktreesDir}/`);
  const safeTmpCwd =
    cwd.startsWith("/tmp/") &&
    !overlapsPath(cwd, dir) &&
    !hidden.some((path) => overlapsPath(cwd, path));
  const mounts: BindMount[] = [{ source: agyStateDir, target: agyHome }];
  if (existsSync(oauthToken))
    mounts.push({ source: oauthToken, target: oauthToken, readonly: true });
  return {
    home,
    writable: [],
    exposedReadOnly: !write && (inWorktrees || safeTmpCwd) ? [cwd] : [],
    exposedWritable: write ? [cwd] : [],
    hiddenExtra,
    mounts,
  };
}

function sbplString(path: string): string {
  return `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
export function seatbeltProfile(plan: SandboxPlan): string {
  const hidden = hiddenPaths(plan);
  const writable = [...plan.writable, ...plan.exposedWritable];
  const auth = plan.agyOAuth;
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    auth
      ? '(allow file-write* (literal "/dev/null") (literal "/dev/tty"))'
      : `(allow file-write* ${["/dev", "/private/tmp", "/private/var/folders"]
          .map((path) => `(subpath ${sbplString(path)})`)
          .join(" ")})`,
    `(allow file-write* ${writable.map((path) => `(subpath ${sbplString(path)})`).join(" ")})`,
    `(deny file-read* ${hidden.map((path) => `(subpath ${sbplString(path)})`).join(" ")})`,
    `(allow file-read* ${[...plan.exposedReadOnly, ...writable]
      .map((path) => `(subpath ${sbplString(path)})`)
      .join(" ")})`,
    ...(auth
      ? [
          // Process substitution needs data writes, not changes to mode or timestamps.
          '(allow file-write-data (regex #"^/dev/fd/[0-9]+$"))',
          // Node walks the parent chain with lstat before loading the entry point.
          ...[auth.state, join(auth.state, "worktrees"), join(auth.state, "agy-state")].map(
            (path) => `(allow file-read-metadata (literal ${sbplString(path)}))`,
          ),
          // Unlike application.sb we allow reads by default, so deny peer PTYs
          // before granting access to slaves allocated inside this sandbox.
          "(allow pseudo-tty)",
          '(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))',
          '(deny file-read* file-write* file-ioctl (regex #"^/dev/ttys[0-9]+$"))',
          '(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
          `(allow file-read* (literal ${sbplString(auth.token)}))`,
          // rename checks the link itself, not just its target. Protect ancestor
          // directory entries too, while leaving other CLI state files writable.
          ...[auth.token, auth.tokenLink, dirname(auth.tokenLink), dirname(dirname(auth.tokenLink))]
            .map((path) => `(deny file-write* (literal ${sbplString(path)}))`),
          ...["/usr/bin/security", "/bin/launchctl", "/usr/bin/open"].flatMap((path) => [
            `(deny process-exec (literal ${sbplString(path)}))`,
            `(deny file-read-data (literal ${sbplString(path)}))`,
          ]),
        ]
      : []),
  ].join("\n");
}

export function sandboxed(
  plan: SandboxPlan,
  command: string,
  argv: string[],
  platform: NodeJS.Platform = process.platform,
): Launch {
  for (const path of plan.writable) mkdirSync(path, { recursive: true, mode: 0o700 });
  if (platform === "linux") return { command: "bwrap", args: bwrapArgs(plan, argv, command) };
  if (platform === "darwin")
    return {
      command: "/usr/bin/sandbox-exec",
      args: ["-p", seatbeltProfile(plan), command, ...argv],
    };
  throw failure(5, `No sandbox for ${platform}; use --read-only`);
}
