import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  constants,
  closeSync,
  chmodSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseHandle } from "./handle.ts";
import type { Agent } from "./handle.ts";
import type { BoardState } from "./board.ts";
import type { WorkerMode, Worktree } from "./worktree.ts";

export type SessionRecord = {
  casmId: string;
  agent: Agent;
  nativeId: string | null;
  aliases: string[];
  cwd: string;
  parent: string | null;
  depth: number;
  pid: number | null;
  processStart: string | null;
  status: "running" | "done" | "failed";
  result: string | null;
  reason: string | null;
  outputFile: string;
  errorFile: string;
  write: boolean;
  model: string | null;
  timeout: number;
  prompt: string;
  resume: boolean;
  turns: { result: string | null; reason: string | null; status: "done" | "failed" }[];
  // null for records written before agent-board stage 2.
  board: BoardState | null;
  // Absent in records written before the worker profile: derived from write, null.
  mode: WorkerMode;
  worktree: Worktree | null;
  // The worker CODEX_HOME; null means the user's (records written before the worker profile).
  workerHome: string | null;
};
export type Failure = Error & { exitCode: number };
export function failure(exitCode: number, message: string): Failure {
  return Object.assign(new Error(message), { exitCode });
}
export function errorMessage(error: Error | string): string {
  return error instanceof Error ? error.message : String(error);
}
export function rethrow(error: Error): never {
  process.stderr.write(`casm: ${errorMessage(error)}\n`);
  throw error;
}
export function isMissing(error: NodeJS.ErrnoException): boolean {
  return error.code === "ENOENT";
}
export function stateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"), "casm");
}
export function ensureState(dir = stateDirectory()): string {
  try {
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077) !== 0) {
      throw failure(3, `Unsafe state directory (symlink or group/other permissions): ${dir}`);
    }
  } catch (error) {
    if (!isMissing(error as NodeJS.ErrnoException)) rethrow(error as Error);
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
    try {
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o700);
    } catch (creationError) {
      if ((creationError as NodeJS.ErrnoException).code !== "EEXIST")
        rethrow(creationError as Error);
    }
    // Recheck after mkdir to reject a concurrent creator with unsafe permissions.
    return ensureState(dir);
  }
  return dir;
}
function uuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw failure(2, "Invalid casmId");
  }
  return value;
}
export function recordPath(dir: string, id: string): string {
  return join(dir, `${uuid(id)}.json`);
}
export function handleKey(handle: string): string {
  parseHandle(handle);
  return createHash("sha256").update(handle).digest("hex");
}
export function atomicWrite(path: string, data: string): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}
export function saveRecord(dir: string, record: SessionRecord): void {
  ensureState(dir);
  for (const alias of record.aliases) parseHandle(alias);
  for (const alias of record.aliases) {
    atomicWrite(
      join(dir, `index-${handleKey(alias)}.json`),
      JSON.stringify({ casmId: record.casmId }),
    );
  }
  atomicWrite(recordPath(dir, record.casmId), `${JSON.stringify(record)}\n`);
}
function privateRead(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if ((fstatSync(fd).mode & 0o077) !== 0)
      throw failure(3, `Unsafe state file permissions: ${path}`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
export function readRecord(dir: string, id: string): SessionRecord {
  ensureState(dir);
  const record = JSON.parse(privateRead(recordPath(dir, id))) as SessionRecord;
  if (record.casmId !== id) throw failure(3, `Record ID mismatch: ${id}`);
  record.board ??= null;
  record.mode ??= record.write ? "in-place" : "read-only";
  record.worktree ??= null;
  record.workerHome ??= null;
  return record;
}
export function findRecord(dir: string, handle: string): SessionRecord | null {
  const key = handleKey(handle);
  ensureState(dir);
  try {
    const index = JSON.parse(privateRead(join(dir, `index-${key}.json`))) as { casmId: string };
    return readRecord(dir, index.casmId);
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) return null;
    rethrow(error as Error);
  }
}
export function listRecords(dir: string): SessionRecord[] {
  ensureState(dir);
  return readdirSync(dir)
    .filter((name) => /^[0-9a-f-]{36}\.json$/i.test(name))
    .map((name) => readRecord(dir, name.slice(0, -5)));
}

export function processStart(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[0] === "Z" ? null : (fields[19] ?? null);
    } catch (error) {
      if (
        isMissing(error as NodeJS.ErrnoException) ||
        (error as NodeJS.ErrnoException).code === "ESRCH"
      )
        return null;
      rethrow(error as Error);
    }
  }
  if (process.platform === "darwin") {
    const result = spawnSync("/bin/ps", ["-o", "lstart=", "-o", "stat=", "-p", String(pid)], {
      shell: false,
      env: { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error) throw result.error;
    if (result.status === 1) return null;
    if (result.status !== 0)
      throw failure(3, `Cannot inspect process ${pid}: ${result.stderr.trim()}`);
    const text = result.stdout.trim();
    return text === "" || /\bZ\S*$/.test(text) ? null : text.replace(/\s+\S+$/, "");
  }
  throw failure(3, `Unsupported platform: ${process.platform}`);
}
export function processMatches(pid: number | null, start: string | null): boolean {
  if (pid === null || start === null) return false;
  return processStart(pid) === start;
}
type Owner = { pid: number; start: string | null; token: string };
export function acquireLock(dir: string, handle: string): () => void {
  const path = join(ensureState(dir), `lock-${handleKey(handle)}`);
  const owner: Owner = { pid: process.pid, start: processStart(process.pid), token: randomUUID() };
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const fd = openSync(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, JSON.stringify(owner));
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          if ((JSON.parse(privateRead(path)) as Owner).token === owner.token) unlinkSync(path);
        } catch (error) {
          if (!isMissing(error as NodeJS.ErrnoException)) rethrow(error as Error);
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") rethrow(error as Error);
      try {
        const stat = lstatSync(path);
        const prior = JSON.parse(privateRead(path)) as Owner;
        if (processMatches(prior.pid, prior.start)) throw failure(4, `Session locked: ${handle}`);
        const current = lstatSync(path);
        if (current.ino === stat.ino && current.dev === stat.dev) unlinkSync(path);
      } catch (readError) {
        if (readError instanceof SyntaxError)
          throw failure(4, `Session lock is being initialized: ${handle}`);
        if (!isMissing(readError as NodeJS.ErrnoException)) rethrow(readError as Error);
      }
    }
  }
  throw failure(4, `Session lock contention: ${handle}`);
}
