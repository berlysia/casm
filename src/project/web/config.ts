// web.json: who may use the web window and under which name it is served. Read like serve.json:
// a regular 0600 file owned by the user, no symlink; without it the window does not start.
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  lstatSync,
  readdirSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { ensurePrivateSubdir, ensureState, failure } from "../../state.ts";
import { overlapsState } from "../store.ts";

export type WebConfig = {
  // Tailscale login of the one person allowed in (Tailscale-User-Login).
  owner: string;
  // The ts.net name Tailscale Serve answers on; the passkey RP ID.
  host: string;
  // The HTTPS port Tailscale Serve listens on (443 when omitted).
  httpsPort: number;
  // The loopback port casm web listens on.
  port: number;
  repos?: string[];
  repoRoots?: string[];
  notify: { ntfy: string | null };
};

const EXAMPLE = `{"owner": "you@example.com", "host": "machine.tailnet.ts.net", "httpsPort": 443, "port": 7417, "repoRoots": ["~/workspace"]}`;
// Where to look up the values and how to make the file private, shown with the errors.
const LOOKUP =
  "host は tailscale status --json の Self.DNSName（末尾の . を除く）、owner は同じ出力の User にある自分の LoginName";
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export function webConfigPath(dir: string): string {
  return join(ensureState(dir), "web.json");
}
export function webDir(dir: string): string {
  return ensurePrivateSubdir(dir, "web");
}

export function loadWebConfig(dir: string): WebConfig {
  const path = webConfigPath(dir);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT")
      throw failure(
        2,
        `casm web needs ${path} (0600), for example: ${EXAMPLE} — 作ったら chmod 600 ${path}。${LOOKUP}`,
      );
    if (code === "ELOOP")
      throw failure(
        3,
        `Unsafe web.json (symlink): ${path} — シンボリックリンクでない通常ファイルを置く`,
      );
    throw error;
  }
  let raw: string;
  try {
    const stat = fstatSync(fd);
    const uid = process.getuid?.();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid))
      throw failure(
        3,
        `Unsafe web.json permissions (must be 0600): ${path} — 自分の持ち物の通常ファイルにして chmod 600 ${path}`,
      );
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw failure(3, `Invalid JSON in web.json: ${path}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw failure(3, "web.json must be a JSON object");
  const owner = value.owner;
  if (typeof owner !== "string" || owner.length === 0 || owner.length > 320 || /\s/.test(owner))
    throw failure(3, `web.json: owner must be a Tailscale login — ${LOOKUP}`);
  const host = typeof value.host === "string" ? value.host.toLowerCase().replace(/\.$/, "") : "";
  if (!HOST.test(host))
    throw failure(3, `web.json: host must be a DNS name like machine.tailnet.ts.net — ${LOOKUP}`);
  const httpsPort = port(value.httpsPort ?? 443, "httpsPort");
  const listen = port(value.port ?? 7417, "port");
  const notify = (value.notify ?? {}) as Record<string, unknown>;
  const ntfy = notify.ntfy ?? null;
  if (ntfy !== null && (typeof ntfy !== "string" || !/^https:\/\/[^\s]+$/.test(ntfy)))
    throw failure(3, "web.json: notify.ntfy must be an https URL");
  const config: WebConfig = { owner, host, httpsPort, port: listen, notify: { ntfy } };
  for (const key of ["repos", "repoRoots"] as const) {
    const paths = value[key];
    if (paths === undefined) continue;
    if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string" && p.length > 0))
      throw failure(3, `web.json の ${key} にはパスの配列を指定してください`);
    config[key] = paths;
  }
  return config;
}

function port(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535)
    throw failure(3, `web.json: ${name} must be a port number`);
  return value;
}

// What the browser sends as Host and Origin when it reaches the window through Tailscale Serve.
export function publicHost(config: WebConfig): string {
  return config.httpsPort === 443 ? config.host : `${config.host}:${config.httpsPort}`;
}
export function publicOrigin(config: WebConfig): string {
  return `https://${publicHost(config)}`;
}

const expand = (path: string) =>
  path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;

// Resolve only administrator-configured paths. Request-supplied paths are opaque strings.
export function allowedRepos(dir: string, config: WebConfig): string[] {
  const found = new Set<string>();
  const inspect = (path: string): void => {
    try {
      const repo = realpathSync(path);
      if (repo !== resolve(path) || overlapsState(dir, repo)) return;
      const marker = join(repo, ".git");
      const stat = lstatSync(marker);
      if (!stat.isDirectory() && !stat.isFile()) return;
      const git = spawnSync("git", ["rev-parse", "--resolve-git-dir", marker], {
        encoding: "utf8",
      });
      if (git.status === 0 && !overlapsState(dir, git.stdout.trim())) found.add(repo);
    } catch {
      // Configured repositories may have moved or become unreadable.
    }
  };
  for (const path of config.repos ?? []) inspect(expand(path));
  for (const path of config.repoRoots ?? []) {
    const root = expand(path);
    try {
      const parent = realpathSync(root);
      const state = realpathSync(dir);
      if (parent !== resolve(root) || parent === state || parent.startsWith(state + sep)) continue;
      for (const child of readdirSync(parent, { withFileTypes: true }))
        if (child.isDirectory()) inspect(join(parent, child.name));
    } catch {
      // Ignore inaccessible roots.
    }
  }
  return [...found].toSorted();
}
