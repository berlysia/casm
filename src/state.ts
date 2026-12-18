import type { Publication } from "./project/change-message.ts";
import type { Attachment } from "./project/types.ts";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  constants,
  closeSync,
  chmodSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  linkSync,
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
import { parseHandle, validUUID } from "./handle.ts";
import type { Agent } from "./handle.ts";
import type { BoardState } from "./board.ts";
import type { CloudState } from "./cloud.ts";
import type { WorkerMode, Worktree } from "./worktree.ts";

export const SCHEMA_VERSION = 1;
export const PROMPT_FIRST_LINE_MAX_BYTES = 2048;

export type TurnRecord = {
  result: string | null;
  reason: string | null;
  status: "done" | "failed";
  startedAt: string | null;
  finishedAt: string | null;
  promptSha256: string | null;
  promptFirstLine: string | null;
};

export type SessionRecord = {
  // 0 for legacy records written before contract v1; current records write SCHEMA_VERSION.
  schemaVersion: number;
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
  // Keep the isolated HOME and a read-only Seatbelt profile on later turns too.
  agyReadOnlyFallback?: boolean;
  model: string | null;
  effort: string | null;
  // The model the CLI reported for the last finished turn; absent when it did not say.
  ranModel?: string;
  timeout: number;
  startedAt: string | null;
  finishedAt: string | null;
  lastOutputAt: string | null;
  turnStartedAt: string | null;
  prompt: string;
  // Hash of the full role text last delivered on a successful project turn.
  deliveredRoleSha256?: string;
  attachments?: Attachment[];
  // Only the hub can supply snapshots of this worker's own clean commit.
  // Ordinary attachments keep their inherited taint in launchDetached.
  previewImages?: Attachment[];
  resume: boolean;
  turns: TurnRecord[];
  // null for records written before agent-board stage 2.
  board: BoardState | null;
  // Absent in records written before the worker profile: derived from write, null.
  mode: WorkerMode;
  worktree: Worktree | null;
  copy?: Publication & { head: string };
  // The worker CODEX_HOME; null means the user's (records written before the worker profile).
  workerHome: string | null;
  // The project thread this worker runs (casm project); null outside a project and in older records.
  project: ProjectBinding | null;
  // claude-cloud only; null for other agents and older records.
  cloud: CloudState | null;
};
export type ProjectBinding = {
  title?: string;
  name: string;
  thread: string;
  role: "thread" | "coordinator";
};

export function hashPrompt(prompt: string): string {
  return createHash("sha256").update(prompt, "utf8").digest("hex");
}

export function firstLineOfPrompt(prompt: string, maxBytes = PROMPT_FIRST_LINE_MAX_BYTES): string {
  const newline = prompt.indexOf("\n");
  const line = (newline === -1 ? prompt : prompt.slice(0, newline)).replace(/\r$/, "");
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  let out = "";
  let bytes = 0;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}
// `lock` classifies acquireLock failures so callers never parse the message to decide on a retry.
export type LockState = "held" | "initializing" | "contention";
// `wait` marks a refusal that clears without the person, so a window can retry and say why.
export type FailureWait = "busy" | "verifying" | "delivering" | "resolving";
export type Failure = Error & { exitCode: number; lock?: LockState; wait?: FailureWait };
export function failure(exitCode: number, message: string, lock?: LockState): Failure {
  const error: Failure = Object.assign(new Error(message), { exitCode });
  if (lock !== undefined) error.lock = lock;
  return error;
}
export function waitFailure(message: string, wait: FailureWait): Failure {
  return Object.assign(failure(4, message), { wait });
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
// An older launcher updates only CASM_ and leaves PEDUM_ at the previous generation.
// Validate both before comparing them so a valid spelling cannot mask an invalid one.
export function depthSetting(
  env: NodeJS.ProcessEnv,
  key: "DEPTH" | "MAX_DEPTH",
): number | undefined {
  let result: number | undefined;
  for (const prefix of ["CASM_", "PEDUM_"]) {
    const raw = env[prefix + key];
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) throw failure(6, `Invalid ${prefix}${key}`);
    if (result === undefined) result = value;
    else result = key === "DEPTH" ? Math.max(result, value) : Math.min(result, value);
  }
  return result;
}
export function currentDepth(env: NodeJS.ProcessEnv): number {
  return depthSetting(env, "DEPTH") ?? 0;
}
// Resolve without creating anything. A dangling link still occupies its name.
function namedDirectory(parent: string): string {
  const old = join(parent, "casm");
  const next = join(parent, "pedum");
  try {
    if (!lstatSync(next, { throwIfNoEntry: false })) return old;
    if (!lstatSync(old, { throwIfNoEntry: false })) return next;
  } catch (error) {
    throw failure(
      3,
      "Cannot inspect " + old + " and " + next + ": " + errorMessage(error as Error),
    );
  }
  throw failure(3, "Both directories exist: " + old + " and " + next);
}
export function configDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return namedDirectory(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"));
}
export function stateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return namedDirectory(env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"));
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
export function ensurePrivateSubdir(dir: string, name: string): string {
  const subdir = join(ensureState(dir), name);
  const verify = (): string => {
    const stat = lstatSync(subdir);
    if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077) !== 0) {
      throw failure(3, `Unsafe ${name} directory: ${subdir}`);
    }
    return subdir;
  };
  try {
    return verify();
  } catch (error) {
    if (!isMissing(error as NodeJS.ErrnoException)) rethrow(error as Error);
    try {
      mkdirSync(subdir, { mode: 0o700 });
      chmodSync(subdir, 0o700);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    return verify();
  }
}
function uuid(value: string): string {
  if (!validUUID(value)) {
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
export function atomicWrite(path: string, data: string | Uint8Array): void {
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
export function privateRead(path: string): string {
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
  record.schemaVersion ??= 0;
  record.effort ??= null;
  record.startedAt ??= null;
  record.finishedAt ??= null;
  record.lastOutputAt ??= null;
  record.turnStartedAt ??= null;
  record.turns = (record.turns ?? []).map((turn) => ({
    result: turn.result ?? null,
    reason: turn.reason ?? null,
    status: turn.status,
    startedAt: turn.startedAt ?? null,
    finishedAt: turn.finishedAt ?? null,
    promptSha256: turn.promptSha256 ?? null,
    promptFirstLine: turn.promptFirstLine ?? null,
  }));
  record.board ??= null;
  record.mode ??= record.write ? "in-place" : "read-only";
  record.worktree ??= null;
  record.workerHome ??= null;
  record.project ??= null;
  record.cloud ??= null;
  return record;
}
export function findRecord(dir: string, handle: string): SessionRecord | null {
  const key = handleKey(handle);
  ensureState(dir);
  try {
    const index = JSON.parse(privateRead(join(dir, `index-${key}.json`))) as { casmId: string };
    const record = readRecord(dir, index.casmId);
    // A stale index is not a grant to use a spelling no longer registered.
    return record.aliases.includes(handle) ? record : null;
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
// Keep native birth times for compatibility with older hubs. Where ps is
// denied, only locks may wait for a PID to disappear. processMatches also
// authorizes signals, so it must never fall back to a PID alone.
// All worker threads in one Node process share the time origin.
const opaqueStart = "lock:" + performance.timeOrigin;
let ownStart: string | undefined;
function psDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return process.platform === "darwin" && (code === "EPERM" || code === "EACCES");
}
function lockOwner(): Owner {
  if (ownStart === undefined) {
    try {
      ownStart = processStart(process.pid) ?? opaqueStart;
    } catch (error) {
      if (!psDenied(error)) throw error;
      ownStart = opaqueStart;
    }
  }
  return { pid: process.pid, start: ownStart, token: randomUUID() };
}

export function lockOwnerAlive(pid: number, start: string | null): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof start !== "string") return false;
  if (start.startsWith("lock:")) {
    if (pid === process.pid) return start === opaqueStart;
  } else {
    try {
      return processMatches(pid, start);
    } catch (error) {
      if (!psDenied(error)) throw error;
      // A legacy macOS lstart value always includes a time of day.
      if (!/\d\d:\d\d:\d\d/.test(start)) return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

// quiet: a held lock is thrown without the stderr line rethrow() writes, for callers that retry.
export function acquireLock(dir: string, handle: string, quiet = false): () => void {
  const path = join(ensureState(dir), `lock-${handleKey(handle)}`);
  const owner = lockOwner();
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
        if (lockOwnerAlive(prior.pid, prior.start))
          throw failure(4, `Session locked: ${handle}`, "held");
        const current = lstatSync(path);
        if (current.ino === stat.ino && current.dev === stat.dev) unlinkSync(path);
      } catch (readError) {
        if (readError instanceof SyntaxError)
          throw failure(4, `Session lock is being initialized: ${handle}`, "initializing");
        if (quiet && (readError as Failure).lock === "held") throw readError;
        if (!isMissing(readError as NodeJS.ErrnoException)) rethrow(readError as Error);
      }
    }
  }
  throw failure(4, `Session lock contention: ${handle}`, "contention");
}

// A synchronous pause for lock retries in code that cannot await (the supervisor's finish).
const pauseCell = new Int32Array(new SharedArrayBuffer(4));
export function pauseSync(ms: number): void {
  Atomics.wait(pauseCell, 0, 0, ms);
}
// A lock named by a free-form key (acquireLock takes only session handles). Contention is retried
// quietly every retryMs, up to attempts times, then fails with exit 4. A lock whose owner process
// is gone is taken over.
// Whether a live process holds the keyed lock (for example "casm-hub" while `casm hub run` runs).
export function keyedLockHeld(dir: string, key: string): boolean {
  try {
    const owner = JSON.parse(privateRead(join(dir, "locks", key.replace(":", "_")))) as Owner;
    return lockOwnerAlive(owner.pid, owner.start);
  } catch {
    return false;
  }
}

export function acquireKeyedLock(
  dir: string,
  key: string,
  options: { retryMs?: number; attempts?: number } = {},
): () => void {
  if (!/^[a-z][a-z0-9-]*(:[a-z0-9][a-z0-9-]*)?$/.test(key))
    throw failure(2, `Invalid lock key: ${key}`);
  const retryMs = options.retryMs ?? 10;
  const attempts = options.attempts ?? 300;
  const path = join(ensurePrivateSubdir(dir, "locks"), key.replace(":", "_"));
  const owner = lockOwner();
  // Publish a fully initialized owner. A process killed before link() only leaves
  // its private staging file, never an empty lock that nobody can reclaim.
  const staged = path + "." + owner.token;
  writeFileSync(staged, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
  function claim(name: string): boolean {
    try {
      linkSync(staged, name);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    try {
      const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = fstatSync(fd);
        if ((before.mode & 0o077) !== 0) throw failure(3, "Unsafe lock permissions");
        const prior = JSON.parse(readFileSync(fd, "utf8")) as Owner;
        if (lockOwnerAlive(prior.pid, prior.start)) return false;
        // Serialize reapers of this particular owner. stat/unlink alone allows a
        // second reaper to unlink whoever won the race to replace the dead owner.
        const guard =
          path +
          ".reap-" +
          createHash("sha256")
            .update(name + ":" + prior.token)
            .digest("hex");
        if (!claim(guard)) return false;
        try {
          const now = lstatSync(name);
          if (now.dev !== before.dev || now.ino !== before.ino) return false;
          unlinkSync(name);
          try {
            linkSync(staged, name);
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
        } finally {
          unlinkSync(guard);
        }
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && !isMissing(error as NodeJS.ErrnoException))
        throw error;
    }
    return false;
  }
  try {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (claim(path)) {
        let held = true;
        return () => {
          if (!held) return;
          held = false;
          if ((JSON.parse(privateRead(path)) as Owner).token === owner.token) unlinkSync(path);
        };
      }
      if (attempt + 1 < attempts) pauseSync(retryMs);
    }
  } finally {
    unlinkSync(staged);
  }
  throw failure(4, `Lock contention: ${key}`, "contention");
}
