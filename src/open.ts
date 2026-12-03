import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { markOpenBody } from "./envelope.ts";
import type { Origin } from "./envelope.ts";
import { agents as knownAgents, validId } from "./handle.ts";
import type { Agent } from "./handle.ts";
import { findOpenRecord, listOpenRecords, openOutput, saveOpenRecord } from "./open-state.ts";
import { sendToAgyHost, startAgyHost } from "./open-agy-host.ts";
import { codexStatusResolver, openCodex, sendCodex } from "./open-codex.ts";
import type { OpenOutput, OpenRecord, OpenSendResult, OpenStatus } from "./open-state.ts";
import { milliseconds, sleep } from "./proc.ts";
import {
  SCHEMA_VERSION,
  currentDepth,
  ensureState,
  failure,
  firstLineOfPrompt,
  hashPrompt,
  processMatches,
  recordPath,
  stateDirectory,
} from "./state.ts";

const MAX_PROMPT_BYTES = 100 * 1024;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const MODEL_PATTERN = /^[A-Za-z0-9._:/-]+$/;
// Variables a worker session carries. Left in a real session they would make any casm run from
// there look like a worker. User-set variables such as CASM_TORIFUNE_BIN stay.
const WORKER_ENV = [
  "CASM_DEPTH",
  "CASM_MAX_DEPTH",
  "CASM_SELF",
  "CASM_PARENT",
  "CASM_BOARD",
  "CASM_BOARD_ACCESS",
  "CASM_ENV",
];
const OPEN_TUNING_ENV = [
  "CASM_OPEN_POLL_MS",
  "CASM_OPEN_RESOLVE_MS",
  "CASM_OPEN_STATUS_TIMEOUT_MS",
  "CASM_OPEN_START_TIMEOUT_MS",
  "CASM_OPEN_AGY_TIMEOUT_MS",
];

export type OpenOptions = {
  agent: string;
  prompt: string;
  cwd?: string;
  model?: string;
  device?: string;
  origin?: Origin;
  from?: string;
};
type Captured = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  spawnFailed: boolean;
};

export function assertOpenDepth(env: NodeJS.ProcessEnv): void {
  // An env var is a fence against accidental use from a worker, not a boundary; the worker's
  // sandbox is the boundary.
  if (currentDepth(env) >= 1) throw failure(6, "casm open cannot be used from a worker");
}
function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const key of [...WORKER_ENV, ...OPEN_TUNING_ENV]) delete result[key];
  return result;
}
function capture(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string; timeoutMs: number },
): Promise<Captured> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      shell: false,
      env: options.env,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const result: Captured = {
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      truncated: false,
      spawnFailed: false,
    };
    let bytes = 0;
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => {
      result.timedOut = true;
      child.kill("SIGKILL");
      finish();
    }, options.timeoutMs);
    const collect = (key: "stdout" | "stderr") => (data: Buffer) => {
      bytes += data.length;
      if (bytes > MAX_CAPTURE_BYTES) {
        result.truncated = true;
        child.kill("SIGKILL");
        finish();
        return;
      }
      result[key] += data.toString("utf8");
    };
    child.stdout.on("data", collect("stdout"));
    child.stderr.on("data", collect("stderr"));
    child.once("error", () => {
      result.spawnFailed = true;
      finish();
    });
    // A backgrounded daemon may hold the pipes open, so do not wait for them past exit.
    child.once("exit", (code) => {
      result.code = code;
      setTimeout(finish, 100);
    });
    child.once("close", (code) => {
      result.code = code;
      finish();
    });
  });
}
type AgentsResult = { ok: true; items: unknown[] } | { ok: false };
async function claudeAgents(env: NodeJS.ProcessEnv, timeoutMs: number): Promise<AgentsResult> {
  const out = await capture("claude", ["agents", "--json"], {
    env: childEnv(env),
    timeoutMs,
  });
  if (out.spawnFailed || out.timedOut || out.truncated || out.code !== 0) return { ok: false };
  try {
    const parsed = JSON.parse(out.stdout) as unknown;
    return Array.isArray(parsed) ? { ok: true, items: parsed } : { ok: false };
  } catch {
    return { ok: false };
  }
}
function field(item: unknown, key: string): unknown {
  return typeof item === "object" && item !== null
    ? (item as Record<string, unknown>)[key]
    : undefined;
}
function sessionIdFor(items: unknown[], bgId: string): string | null {
  // Interactive sessions have no id; they must not make the whole response unusable.
  const matches = items.filter((item) => field(item, "id") === bgId);
  if (matches.length !== 1) return null;
  const sessionId = field(matches[0], "sessionId");
  return typeof sessionId === "string" && validId(sessionId) ? sessionId : null;
}
function statusTimeout(env: NodeJS.ProcessEnv): number {
  return milliseconds(env, "CASM_OPEN_STATUS_TIMEOUT_MS", 5000);
}

type StatusResolver = { resolve(record: OpenRecord): Promise<OpenStatus>; close(): void };
function statusResolver(env: NodeJS.ProcessEnv): StatusResolver {
  // One `claude agents` call serves every Claude row; none is made when no row needs it.
  let snapshot: Promise<AgentsResult> | null = null;
  const codex = codexStatusResolver(env);
  return {
    async resolve(record) {
      if (record.schemaVersion !== 1) return "unknown";
      if (record.host.type === "codex-daemon") return await codex.resolve(record);
      if (record.host.type === "agy-host") {
        if (record.host.processStart === null) return "unknown";
        return processMatches(record.host.pid, record.host.processStart) ? "live" : "gone";
      }
      if (record.host.type !== "claude-bg") return "unknown";
      if (record.nativeId === null) return "unknown";
      snapshot ??= claudeAgents(env, statusTimeout(env));
      const result = await snapshot;
      if (!result.ok) return "unknown";
      return result.items.some((item) => field(item, "sessionId") === record.nativeId)
        ? "live"
        : "gone";
    },
    close: () => codex.close(),
  };
}
export async function openStatus(record: OpenRecord, env: NodeJS.ProcessEnv): Promise<OpenStatus> {
  const resolver = statusResolver(env);
  try {
    return await resolver.resolve(record);
  } finally {
    resolver.close();
  }
}
export async function openOutputFor(record: OpenRecord, env: NodeJS.ProcessEnv) {
  return openOutput(record, await openStatus(record, env));
}
export async function listOpen(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OpenOutput[]> {
  const resolver = statusResolver(env);
  const records = listOpenRecords(dir);
  try {
    return await Promise.all(
      records.map(async (record) => openOutput(record, await resolver.resolve(record))),
    );
  } finally {
    resolver.close();
  }
}
// Live delivery to an open session. The caller (send.ts) has already applied the O11 mark
// (none / local-agent / data, by route) to body; the first prompt gets the same mark in openSession.
export async function sendToOpen(
  record: OpenRecord,
  body: string,
  env: NodeJS.ProcessEnv,
  dir = stateDirectory(env),
): Promise<OpenSendResult> {
  if (record.host.type === "codex-daemon") return await sendCodex(record, body, env);
  if (record.host.type === "agy-host") return await sendToAgyHost(record, body, env, dir);
  throw failure(7, `live: not supported for ${record.agent} open sessions`);
}
export function lookupOpen(handle: string, dir = ensureState()): OpenRecord | null {
  return findOpenRecord(dir, handle);
}
export function refuseOpenHandle(): never {
  throw failure(2, "open sessions are not supported by wait/resume/cancel");
}

function validate(options: OpenOptions): { agent: "claude" | "codex" | "agy"; cwd: string } {
  if (!(knownAgents as readonly string[]).includes(options.agent))
    throw failure(2, `Unknown agent: ${options.agent}`);
  if (options.agent !== "claude" && options.agent !== "codex" && options.agent !== "agy")
    throw failure(2, `casm open ${options.agent} is not yet supported`);
  if (options.device !== undefined) throw failure(2, "--device is not yet supported for open");
  if (options.model !== undefined && !MODEL_PATTERN.test(options.model))
    throw failure(2, "Invalid --model");
  if (options.model?.startsWith("-")) throw failure(2, "Invalid --model");
  let cwd: string;
  try {
    cwd = realpathSync(options.cwd ?? process.cwd());
    if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
  } catch {
    throw failure(2, `--cwd is not a directory: ${options.cwd ?? process.cwd()}`);
  }
  if (options.prompt === "") throw failure(2, "Prompt is empty");
  if (Buffer.byteLength(options.prompt, "utf8") > MAX_PROMPT_BYTES)
    throw failure(2, "Prompt exceeds 100 KiB");
  return { agent: options.agent, cwd };
}
function bgIdFrom(stdout: string): string | null {
  let found: string | null = null;
  for (const line of stdout.split("\n")) {
    const match = /^backgrounded · ([0-9a-f]{8})/.exec(line);
    if (match) found = match[1]!;
  }
  return found;
}

export type OpenResult = { output: OpenOutput; exitCode: number; notice: string | null };

export async function openSession(
  options: OpenOptions,
  env: NodeJS.ProcessEnv = process.env,
  dir = ensureState(),
): Promise<OpenResult> {
  assertOpenDepth(env);
  const { agent, cwd } = validate(options);
  if (agent === "codex")
    return await openCodex(
      {
        prompt: options.prompt,
        body: markOpenBody(options.prompt, { origin: options.origin, from: options.from, env }),
        cwd,
        origin: recordOrigin(options),
        ...(options.model === undefined ? {} : { model: options.model }),
      },
      env,
      dir,
    );
  if (agent === "agy") return await openAgy(options, cwd, env, dir);
  return await openClaude(options, agent, cwd, env, dir);
}
function recordOrigin(options: OpenOptions): { device: string; from: string } | null {
  return options.origin?.kind === "serve"
    ? { device: options.origin.device, from: options.from ?? "unknown" }
    : null;
}
function agyTimeout(env: NodeJS.ProcessEnv): number {
  const raw = env.CASM_OPEN_AGY_TIMEOUT_MS;
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return 60_000;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : 60_000;
}
async function openAgy(
  options: OpenOptions,
  cwd: string,
  env: NodeJS.ProcessEnv,
  dir: string,
): Promise<OpenResult> {
  const casmId = randomUUID();
  const started = await startAgyHost({
    dir,
    casmId,
    cwd,
    body: markOpenBody(options.prompt, { origin: options.origin, from: options.from, env }),
    ...(options.model === undefined ? {} : { model: options.model }),
    env: childEnv(env),
    timeoutMs: agyTimeout(env),
  });
  if (started.kind === "failed")
    throw failure(
      12,
      `agy host failed: ${started.reason}; log tail: ${JSON.stringify(started.logTail)}`,
    );
  const record: OpenRecord = {
    schemaVersion: SCHEMA_VERSION,
    kind: "open",
    casmId,
    agent: "agy",
    nativeId: started.conversationId,
    aliases: [`agy:${started.conversationId}`],
    cwd,
    host: started.host,
    createdAt: Date.now(),
    promptSha256: hashPrompt(options.prompt),
    promptFirstLine: firstLineOfPrompt(options.prompt),
    origin: recordOrigin(options),
  };
  try {
    saveOpenRecord(dir, record, true);
  } catch (error) {
    started.abort();
    // The record file may be written before the index fails; a record of a stopped host is noise.
    try {
      unlinkSync(recordPath(join(dir, "open"), casmId));
    } catch {
      // Not written.
    }
    throw error;
  }
  started.acknowledge();
  return { output: openOutput(record, "live"), exitCode: 0, notice: null };
}
async function openClaude(
  options: OpenOptions,
  agent: Agent,
  cwd: string,
  env: NodeJS.ProcessEnv,
  dir: string,
): Promise<OpenResult> {
  const started = await capture(
    "claude",
    [
      "--bg",
      ...(options.model === undefined ? [] : ["--model", options.model]),
      "--",
      markOpenBody(options.prompt, { origin: options.origin, from: options.from, env }),
    ],
    { env: childEnv(env), cwd, timeoutMs: milliseconds(env, "CASM_OPEN_START_TIMEOUT_MS", 60_000) },
  );
  if (started.spawnFailed || started.timedOut || started.truncated || started.code !== 0) {
    const tail = started.stderr.slice(-2000).trim();
    if (started.stderr.includes("Workspace not trusted"))
      throw failure(
        12,
        `claude does not trust ${cwd}; run claude once in that directory and accept the trust prompt (${tail})`,
      );
    throw failure(12, `claude --bg failed (exit ${started.code ?? "none"}): ${tail}`);
  }
  const bgId = bgIdFrom(started.stdout);
  if (bgId === null) throw failure(12, "claude --bg did not report a session id");

  const record: OpenRecord = {
    schemaVersion: SCHEMA_VERSION,
    kind: "open",
    casmId: randomUUID(),
    agent,
    nativeId: null,
    aliases: [],
    cwd,
    host: { type: "claude-bg", bgId },
    createdAt: Date.now(),
    promptSha256: hashPrompt(options.prompt),
    promptFirstLine: firstLineOfPrompt(options.prompt),
    origin: recordOrigin(options),
  };
  // Saved before the lookup so a casm that dies mid-lookup still leaves a trace of the session.
  saveOpenRecord(dir, record, false);

  const poll = milliseconds(env, "CASM_OPEN_POLL_MS", 500);
  const deadline = Date.now() + milliseconds(env, "CASM_OPEN_RESOLVE_MS", 10_000);
  let sessionId: string | null = null;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const result = await claudeAgents(env, Math.min(statusTimeout(env), remaining));
    if (result.ok) {
      sessionId = sessionIdFor(result.items, bgId);
      if (sessionId !== null) break;
    }
    if (deadline - Date.now() <= poll) break;
    await sleep(poll);
  }
  if (sessionId === null) {
    return {
      output: openOutput(record, "unknown"),
      exitCode: 12,
      notice: `could not resolve the session id for background id ${bgId}; check with \`claude agents\` and stop it with \`claude stop ${bgId}\``,
    };
  }
  const resolved: OpenRecord = {
    ...record,
    nativeId: sessionId,
    aliases: [`claude:${sessionId}`],
  };
  saveOpenRecord(dir, resolved, true);
  return {
    output: openOutput(resolved, "live"),
    exitCode: 0,
    notice: null,
  };
}
