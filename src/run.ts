import { normalizedEnv } from "./env.ts";
import { readEvents, COORD } from "./project/store.ts";
import type { Attachment } from "./project/types.ts";
import { rmSync, writeFileSync } from "node:fs";
import { ingestTurn } from "./project/ingest.ts";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { getAdapter } from "./adapters/index.ts";
import { darwinAgyCanWrite } from "./agy-darwin.ts";
import { OPENCODE_MODEL_PREFIX } from "./adapters/opencode.ts";
import { effectiveAccess, inheritedTaint, noBoard, readDigest, resolveBoard } from "./board.ts";
import type { BoardAccess, BoardState } from "./board.ts";
import { parseHandle } from "./handle.ts";
import type { Agent } from "./handle.ts";
import {
  interruptMarker,
  launchWorker,
  milliseconds,
  signalGroup,
  sleep,
  verifyWriteConfined,
  verifyWrite,
} from "./proc.ts";
import {
  acquireLock,
  ensureState,
  failure,
  findRecord,
  firstLineOfPrompt,
  hashPrompt,
  listRecords,
  processMatches,
  readRecord,
  rethrow,
  saveRecord,
  SCHEMA_VERSION,
} from "./state.ts";
import type { Adapter } from "./adapters/types.ts";
import type { Failure, ProjectBinding, SessionRecord } from "./state.ts";
import { CLOUD_AGENT, MAX_CLOUD_PROMPT_BYTES } from "./cloud.ts";
import type { CloudState } from "./cloud.ts";
import { createWorktree, snapshot } from "./worktree.ts";
import type { WorkerMode, Worktree } from "./worktree.ts";

export type SpawnOptions = {
  agent: Agent;
  prompt: string;
  attachments?: Attachment[];
  // Without mode: write=true is in-place, otherwise read-only. The CLI defaults to worktree.
  mode?: WorkerMode;
  write?: boolean;
  cwd?: string;
  model?: string;
  effort?: string;
  timeout?: number;
  background?: boolean;
  board?: BoardAccess;
  // casm project: the id is issued before the ledger entry so both name the same worker.
  startCommit?: string;
  casmId?: string;
  project?: ProjectBinding;
  // Called once the worker runs, before a foreground start waits for it.
  onLaunched?: (record: SessionRecord) => void;
};
export type TurnOutput = {
  status: "done" | "failed";
  reason: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  promptSha256: string | null;
  promptFirstLine: string | null;
};
export type SessionOutput = {
  schemaVersion: number;
  handle: string;
  aliases: string[];
  agent: Agent;
  nativeId: string | null;
  status: "running" | "done" | "failed";
  result: string | null;
  reason: string | null;
  cwd: string;
  model: string | null;
  effort: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastOutputAt: string | null;
  turns: TurnOutput[];
  board: BoardState | null;
  mode: WorkerMode;
  worktree: Worktree | null;
  cloud: CloudOutput | null;
};
export type CloudOutput = Pick<
  CloudState,
  "remote" | "branch" | "sessionUrl" | "startedFrom" | "turn" | "received"
>;
function cloudOutput(cloud: CloudState | null): CloudOutput | null {
  if (cloud === null) return null;
  const { remote, branch, sessionUrl, startedFrom, turn, received } = cloud;
  return { remote, branch, sessionUrl, startedFrom, turn, received };
}
// claude-cloud: casm only stops waiting; the cloud session itself keeps running.
export function cancelReason(record: SessionRecord): string {
  if (record.agent !== CLOUD_AGENT) return "cancelled";
  return record.nativeId === null
    ? "cancelled during creation; a cloud session may exist (see claude.ai/code)"
    : "cancelled; the cloud session keeps running";
}
export function sessionOutput(record: SessionRecord): SessionOutput {
  return {
    schemaVersion: record.schemaVersion,
    handle: record.nativeId === null ? record.aliases[0]! : `${record.agent}:${record.nativeId}`,
    aliases: record.aliases,
    agent: record.agent,
    nativeId: record.nativeId,
    status: record.status,
    result: record.result,
    reason: record.reason,
    cwd: record.cwd,
    model: record.model,
    effort: record.effort,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    lastOutputAt: record.lastOutputAt,
    turns: record.turns.map((turn) => ({
      status: turn.status,
      reason: turn.reason,
      startedAt: turn.startedAt,
      finishedAt: turn.finishedAt,
      promptSha256: turn.promptSha256,
      promptFirstLine: turn.promptFirstLine,
    })),
    board: record.board,
    mode: record.mode,
    worktree: record.worktree,
    cloud: cloudOutput(record.cloud),
  };
}
export function validateEffort(adapter: Adapter, effort: string | undefined): string | null {
  if (effort === undefined) return null;
  if (adapter.capabilities.efforts.length === 0)
    throw failure(2, `--effort is not supported for ${adapter.command}`);
  if (!adapter.capabilities.efforts.includes(effort))
    throw failure(
      2,
      `Invalid --effort for ${adapter.command}: ${effort} (expected one of: ${adapter.capabilities.efforts.join(", ")})`,
    );
  return effort;
}
function depth(env: NodeJS.ProcessEnv): number {
  const current = Number(env.CASM_DEPTH ?? "0");
  const max = Number(env.CASM_MAX_DEPTH ?? "2");
  if (!Number.isSafeInteger(current) || current < 0 || !Number.isSafeInteger(max) || max < 0)
    throw failure(6, "Invalid CASM_DEPTH or CASM_MAX_DEPTH");
  if (current >= max) throw failure(6, `CASM_DEPTH ${current} >= CASM_MAX_DEPTH ${max}`);
  return current + 1;
}
export function localHandle(
  handle: string,
): ReturnType<typeof parseHandle> & { agent: Agent; nativeId: string } {
  const parsed = parseHandle(handle);
  if ("kind" in parsed || parsed.device !== null)
    throw failure(2, `Remote handles are not enabled in this build (plan-5): ${handle}`);
  return parsed;
}
export function requireRecord(dir: string, handle: string): SessionRecord {
  localHandle(handle);
  const record = findRecord(dir, handle);
  if (record === null) throw failure(2, `Session not found: ${handle}`);
  return record;
}
export function refreshRecord(dir: string, record: SessionRecord): SessionRecord {
  if (record.status !== "running" || processMatches(record.pid, record.processStart)) return record;
  // Re-read under the session lock. A reader of an older turn must never overwrite
  // the supervisor's ready/final record or a concurrently starting resume.
  let release;
  try {
    release = acquireLock(dir, record.aliases[0]!, true);
  } catch (error) {
    if ((error as Failure).exitCode !== 4) throw error;
    return readRecord(dir, record.casmId);
  }
  try {
    const latest = readRecord(dir, record.casmId);
    if (latest.status === "running" && !processMatches(latest.pid, latest.processStart)) {
      latest.status = "failed";
      latest.reason = "orphaned";
      saveRecord(dir, latest);
    }
    return latest;
  } finally {
    release();
  }
}
export function status(handle: string, dir = ensureState()): SessionRecord {
  return refreshRecord(dir, requireRecord(dir, handle));
}
export function sessions(dir = ensureState()): SessionRecord[] {
  return listRecords(dir).map((record) => refreshRecord(dir, record));
}
export async function wait(
  handle: string,
  timeout = Infinity,
  dir = ensureState(),
): Promise<{ record: SessionRecord; exitCode: number }> {
  const deadline = Date.now() + timeout * 1000;
  for (;;) {
    const record = status(handle, dir);
    if (record.status !== "running") return { record, exitCode: record.status === "done" ? 0 : 1 };
    if (Date.now() >= deadline) return { record, exitCode: 10 };
    await sleep(10);
  }
}
export async function waitMany(
  handles: string[],
  options: { any?: boolean; timeout?: number; onFinish?: (record: SessionRecord) => void } = {},
  dir = ensureState(),
): Promise<{ records: SessionRecord[]; exitCode: number }> {
  if (handles.length === 0) throw failure(2, "Expected at least one handle");
  for (const handle of handles) requireRecord(dir, handle);
  const timeout = options.timeout ?? Infinity;
  const any = options.any ?? false;
  const deadline = Date.now() + timeout * 1000;
  const told = new Set<string>();
  for (;;) {
    const records = handles.map((handle) => status(handle, dir));
    const finished = records.filter((record) => record.status !== "running");
    for (const record of finished)
      if (!told.has(record.casmId)) {
        told.add(record.casmId);
        options.onFinish?.(record);
      }
    if ((any && finished.length > 0) || (!any && finished.length === records.length)) {
      return { records, exitCode: finished.some((record) => record.status === "failed") ? 1 : 0 };
    }
    if (Date.now() >= deadline) return { records, exitCode: 10 };
    await sleep(10);
  }
}
export async function cancel(
  handle: string,
  env: NodeJS.ProcessEnv = process.env,
  dir = ensureState(),
  options: { interrupted?: boolean; turn?: number } = {},
): Promise<SessionRecord> {
  const current = status(handle, dir);
  if (current.status !== "running") return current;
  if (options.turn !== undefined && current.turns.length + 1 !== options.turn) return current;
  if (options.interrupted) writeFileSync(interruptMarker(dir, current), "", { mode: 0o600 });
  const pid = current.pid;
  const startToken = current.processStart;
  const grace = milliseconds(env, "CASM_KILL_GRACE_MS", 5000);
  if (pid !== null && processMatches(pid, startToken)) signalGroup(pid, "SIGTERM");
  const deadline = Date.now() + grace + 2000;
  while (Date.now() < deadline) {
    const latest = readRecord(dir, current.casmId);
    if (latest.status !== "running" && !processMatches(pid, startToken)) return latest;
    await sleep(10);
  }
  if (pid !== null && processMatches(pid, startToken)) {
    signalGroup(pid, "SIGKILL");
    const killDeadline = Date.now() + 500;
    while (Date.now() < killDeadline && processMatches(pid, startToken)) await sleep(10);
  }
  const release = acquireLock(dir, current.aliases[0]!);
  try {
    const latest = readRecord(dir, current.casmId);
    if (latest.status !== "running" || latest.turns.length !== current.turns.length) return latest;
    snapshot(latest, env);
    const finishedAt = new Date().toISOString();
    latest.status = options.interrupted ? "done" : "failed";
    latest.reason = options.interrupted ? "interrupted" : cancelReason(latest);
    if (options.interrupted && latest.project) {
      const ingested = ingestTurn(dir, latest, null, "interrupted", latest.reason, false);
      if (!ingested.ok) {
        latest.status = "failed";
        latest.reason = ingested.note;
      }
    }
    latest.finishedAt = finishedAt;
    latest.turns.push({
      status: latest.status,
      result: null,
      reason: latest.reason,
      startedAt: latest.turnStartedAt ?? latest.startedAt,
      finishedAt,
      promptSha256: hashPrompt(latest.prompt),
      promptFirstLine: firstLineOfPrompt(latest.prompt),
    });
    saveRecord(dir, latest);
    if (options.interrupted) rmSync(interruptMarker(dir, current), { force: true });
    return latest;
  } finally {
    release();
  }
}
// claude-cloud writes only on the cloud side, cannot take a model, effort or board, and gets its
// prompt through the environment (CloudJob), which bounds its size.
function refuseCloudOptions(options: SpawnOptions): void {
  if (options.mode !== undefined && options.mode !== "worktree" && options.mode !== "cloud")
    throw failure(2, `claude-cloud writes on its own cloud branch; drop --${options.mode}`);
  if (options.write === true && options.mode === undefined)
    throw failure(2, "claude-cloud writes on its own cloud branch; drop --write");
  if (options.model !== undefined) throw failure(2, "--model is not supported for claude-cloud");
  if (options.effort !== undefined) throw failure(2, "--effort is not supported for claude-cloud");
  if (options.board !== undefined && options.board !== "none")
    throw failure(2, "--board is not supported for claude-cloud");
  checkCloudPrompt(options.prompt);
}
function checkCloudPrompt(prompt: string): void {
  if (Buffer.byteLength(prompt, "utf8") > MAX_CLOUD_PROMPT_BYTES)
    throw failure(2, `claude-cloud prompts are limited to ${MAX_CLOUD_PROMPT_BYTES} bytes`);
}
export async function start(
  options: SpawnOptions,
  env: NodeJS.ProcessEnv = process.env,
  dir = ensureState(),
): Promise<SessionRecord> {
  env = normalizedEnv(env);
  const childDepth = depth(env);
  const adapter = getAdapter(options.agent);
  const effort = validateEffort(adapter, options.effort);
  if (
    options.agent === "opencode" &&
    !(options.model?.startsWith(OPENCODE_MODEL_PREFIX) && options.model.length > 12)
  )
    throw failure(
      2,
      `opencode workers take an OpenCode Go model (--model ${OPENCODE_MODEL_PREFIX}<name>[#variant]); free models and Sarashina are refused, since what is sent to them may be used for training or kept`,
    );
  const cloud = options.agent === CLOUD_AGENT;
  if (cloud) refuseCloudOptions(options);
  const requestedMode: WorkerMode = cloud
    ? "cloud"
    : (options.mode ?? (options.write ? "in-place" : "read-only"));
  const agyReadOnlyFallback =
    process.platform === "darwin" &&
    options.agent === "agy" &&
    requestedMode !== "read-only" &&
    (requestedMode !== "worktree" || !darwinAgyCanWrite(env));
  const mode = agyReadOnlyFallback ? "read-only" : requestedMode;
  const requested = resolve(options.cwd ?? process.cwd());
  if (mode === "in-place") verifyWrite(adapter, requested, env);
  if (mode === "worktree") verifyWriteConfined(adapter);
  const board: BoardState = {
    ...noBoard(),
    access: effectiveAccess(options.board ?? "none", env, dir),
  };
  if (board.access !== "none") {
    const resolved = resolveBoard(env, requested);
    board.id = resolved.id;
    board.tainted = resolved.callerTainted || inheritedTaint(env, dir);
  }
  const casmId = options.casmId ?? randomUUID();
  const handle = `${options.agent}:casm-${casmId}`;
  const worktree =
    mode === "worktree" ? createWorktree(dir, requested, casmId, env, options.startCommit) : null;
  const cwd = worktree?.path ?? requested;
  const now = new Date().toISOString();
  const release = acquireLock(dir, handle);
  const record: SessionRecord = {
    schemaVersion: SCHEMA_VERSION,
    casmId,
    agent: options.agent,
    nativeId: null,
    aliases: [handle],
    cwd,
    parent: env.CASM_SELF ?? null,
    depth: childDepth,
    pid: null,
    processStart: null,
    status: "running",
    result: null,
    reason: null,
    outputFile: join(dir, `${casmId}.stdout`),
    errorFile: join(dir, `${casmId}.stderr`),
    write: mode !== "read-only" && mode !== "cloud",
    ...(agyReadOnlyFallback && { agyReadOnlyFallback: true }),
    model: options.model ?? null,
    effort,
    timeout: options.timeout ?? 1800,
    startedAt: now,
    finishedAt: null,
    lastOutputAt: null,
    turnStartedAt: now,
    prompt: options.prompt,
    ...(options.attachments?.length && { attachments: options.attachments }),
    resume: false,
    turns: [],
    board,
    mode,
    worktree,
    // Project workers get a CODEX_HOME per project and role: AGENTS.md carries the role appendix,
    // and one shared home would let a plain worker and a project worker overwrite each other's.
    workerHome:
      options.agent !== "codex"
        ? null
        : options.project === undefined
          ? join(dir, "codex-home")
          : join(dir, `codex-home-${options.project.name}-${options.project.role}`),
    project: options.project ?? null,
    cloud: null,
  };
  try {
    const launched = await launchWorker(dir, record, env, release);
    options.onLaunched?.(launched);
    return options.background ? launched : (await wait(handle, Infinity, dir)).record;
  } finally {
    release();
  }
}
// A worker saves its final record before it closes its files and drops the lock, so a resume that
// follows wait() can meet a lock whose owner is only finishing. Unlike milliseconds(), 0 is valid
// (no waiting) and the value is capped so a typo cannot hang a resume.
function lockSettleMs(env: NodeJS.ProcessEnv): number {
  const raw = env.CASM_LOCK_SETTLE_MS;
  if (raw === undefined) return 2000;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(value) || value < 0 || value > 10000)
    throw failure(2, "Invalid CASM_LOCK_SETTLE_MS");
  return value;
}
// Why not reorder the worker (unlock, then save): a resume arriving in between would see running
// and fail with the same exit 4. Only a held lock on a record that is no longer running is waited
// out; initializing and contention failures are not about a finishing worker.
async function acquireResumeLock(
  dir: string,
  existing: SessionRecord,
  settleMs: number,
  notAfter: number | undefined,
): Promise<() => void> {
  const until = Math.min(Date.now() + settleMs, notAfter ?? Infinity);
  for (;;) {
    try {
      return acquireLock(dir, existing.aliases[0]!, true);
    } catch (error) {
      if ((error as Failure).lock !== "held") throw error;
      if (readRecord(dir, existing.casmId).status === "running")
        throw failure(4, `Session is running: ${existing.aliases[0]}`);
      // Giving up prints the one stderr line a plain acquireLock failure prints.
      if (Date.now() >= until) rethrow(error as Error);
      await sleep(10);
    }
  }
}
export async function resume(
  handle: string,
  prompt: string,
  timeout = 1800,
  env: NodeJS.ProcessEnv = process.env,
  dir = ensureState(),
  notAfter?: number,
  background = false,
  collect = false,
  onLaunched?: (record: SessionRecord) => void,
  attachments: Attachment[] = [],
  previewImages: Attachment[] = [],
): Promise<SessionRecord> {
  env = normalizedEnv(env);
  const settleMs = lockSettleMs(env);
  const existing = requireRecord(dir, handle);
  if (collect && existing.agent !== CLOUD_AGENT)
    throw failure(2, "--collect is only for claude-cloud workers");
  if (existing.agent === CLOUD_AGENT && !collect) checkCloudPrompt(prompt);
  if (existing.status === "running") throw failure(4, `Session is running: ${handle}`);
  const release = await acquireResumeLock(dir, existing, settleMs, notAfter);
  try {
    if (notAfter !== undefined && Date.now() > notAfter)
      throw failure(5, "Request deadline exceeded");
    const record = readRecord(dir, existing.casmId);
    if (record.status === "running") throw failure(4, `Session is running: ${handle}`);
    // The coordinator holds this same session lock until its close is durable.
    const binding = record.project;
    if (
      binding?.role === "thread" &&
      readEvents(dir, binding.name).some(
        (e) => e.kind === "thread.closed" && e.thread === binding.thread && e.from === COORD,
      )
    )
      throw failure(2, "Thread closed by coordinator");
    if (record.nativeId === null) throw failure(2, `Session has no nativeId: ${handle}`);
    let cloud = record.cloud;
    if (record.agent === CLOUD_AGENT) {
      if (cloud === null) throw failure(2, `claude-cloud record has no cloud state: ${handle}`);
      if (collect && cloud.received >= cloud.turn)
        throw failure(2, `No cloud turn is pending (turn ${cloud.turn} was read): ${handle}`);
      cloud = { ...cloud, collect };
    }
    if (record.worktree?.removed)
      throw failure(
        2,
        `The worker's worktree was pruned (branch ${record.worktree.branch} remains): ${handle}`,
      );
    const childDepth = depth(env);
    if (
      record.write &&
      record.agent === "agy" &&
      process.platform === "darwin" &&
      (record.mode !== "worktree" || record.worktree?.path !== record.cwd || !darwinAgyCanWrite(env))
    ) {
      record.mode = "read-only";
      record.write = false;
      record.agyReadOnlyFallback = true;
    }
    if (record.write) verifyWrite(getAdapter(record.agent), record.cwd, env);
    const board: BoardState = record.board ?? noBoard();
    board.access = effectiveAccess(board.access, env, dir);
    if (board.access !== "none" && board.id !== null) {
      // Copy the resuming caller's taint into the record; when it cannot be read, assume tainted.
      try {
        if (readDigest(env, record.cwd, board.id, null).callerTainted) board.tainted = true;
      } catch (error) {
        board.tainted = true;
        board.reason = `digest failed: ${(error as Error).message}`.slice(0, 300);
      }
      if (inheritedTaint(env, dir)) board.tainted = true;
    }
    const now = new Date().toISOString();
    const next: SessionRecord = {
      ...record,
      schemaVersion: Math.max(record.schemaVersion, SCHEMA_VERSION),
      startedAt: record.startedAt ?? now,
      finishedAt: null,
      lastOutputAt: null,
      turnStartedAt: now,
      prompt,
      attachments,
      previewImages,
      timeout,
      resume: true,
      result: null,
      reason: null,
      status: "running",
      pid: null,
      processStart: null,
      parent: env.CASM_SELF ?? null,
      depth: childDepth,
      board,
      cloud,
    };
    const launched = await launchWorker(dir, next, env, release);
    onLaunched?.(launched);
    return background ? launched : (await wait(handle, Infinity, dir)).record;
  } finally {
    release();
  }
}
