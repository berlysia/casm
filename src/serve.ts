import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { getAdapter } from "./adapters/index.ts";
import { agents, parseHandle, validId } from "./handle.ts";
import type { Agent } from "./handle.ts";
import {
  ackMessage,
  checkHealth,
  getInbox,
  registerSession,
  replyMessage,
  updateSession,
} from "./mailbox.ts";
import { listOpen, lookupOpen, openOutputFor, openSession } from "./open.ts";
import { sleep } from "./proc.ts";
import { resume, sessionOutput, sessions, start, status, wait } from "./run.ts";
import { send } from "./send.ts";
import {
  atomicWrite,
  ensurePrivateSubdir,
  ensureState,
  errorMessage,
  failure,
  findRecord,
  isMissing,
} from "./state.ts";
import { isMode } from "./worktree.ts";
import type { WorkerMode } from "./worktree.ts";

export type ServeOp = "spawn" | "resume" | "send" | "status" | "wait" | "list" | "open";

export type ServePolicy = {
  allowOpen: {
    devices: string[];
    agents: ("claude" | "codex" | "agy")[];
    cwdRoots: string[];
  } | null;
  allowedDevices: string[];
  allowedOps: ServeOp[];
  allowedAgents: Agent[];
  allowedCwdRoots: string[];
  allowWrite: boolean;
  maxConcurrent: number;
  maxPerDay: number;
};

export type ServeRequest = {
  protocol: 1;
  requestId: string;
  op: ServeOp;
  targetHandle?: string;
  agent?: Agent;
  prompt?: string;
  message?: string;
  cwd?: string;
  mode?: WorkerMode;
  write?: boolean;
  worktree?: boolean;
  model?: string;
  effort?: string;
  workerTimeout?: number;
  deadline: number;
  from: string;
  depth: number;
};

export type ServeResponse = {
  protocol: 1;
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  exitCode?: number;
  recovery?: string;
};

export type ServeDeps = {
  send?: typeof send;
  openSession?: typeof openSession;
  // A line for the person watching casm serve: each request and its outcome.
  report?: (text: string) => void;
};

export type ServeRuntimeState = {
  activeSpawns: number;
};

const VALID_OPS = new Set<ServeOp>(["spawn", "resume", "send", "status", "wait", "list"]);

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw failure(3, `serve.json: ${field} must be an array of strings`);
  }
  return value;
}

export function loadServePolicy(dir = ensureState()): ServePolicy | null {
  const path = join(ensureState(dir), "serve.json");
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw failure(3, `Unsafe serve.json (symlink): ${path}`);
    throw error;
  }
  let raw: string;
  try {
    const stat = fstatSync(fd);
    const uid = process.getuid?.();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid)) {
      throw failure(3, `Unsafe serve.json permissions (must be 0600): ${path}`);
    }
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw failure(3, `Invalid JSON in serve.json: ${path}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw failure(3, `serve.json must be a JSON object: ${path}`);
  }
  const obj = parsed as Record<string, unknown>;
  const allowedDevices = stringArray(obj.allowedDevices, "allowedDevices");
  const allowedOps = stringArray(obj.allowedOps, "allowedOps").filter((op): op is ServeOp =>
    VALID_OPS.has(op as ServeOp),
  );
  if (allowedOps.length !== (obj.allowedOps as unknown[]).length) {
    throw failure(3, "serve.json: allowedOps contains invalid op");
  }
  const allowedAgents = stringArray(obj.allowedAgents, "allowedAgents").filter((a): a is Agent =>
    agents.includes(a as Agent),
  );
  if (allowedAgents.length !== (obj.allowedAgents as unknown[]).length) {
    throw failure(3, "serve.json: allowedAgents contains invalid agent");
  }
  const allowedCwdRoots = stringArray(obj.allowedCwdRoots, "allowedCwdRoots");
  if (typeof obj.allowWrite !== "boolean") {
    throw failure(3, "serve.json: allowWrite must be boolean");
  }
  const maxConcurrent = obj.maxConcurrent ?? 2;
  const maxPerDay = obj.maxPerDay ?? 20;
  if (
    !Number.isSafeInteger(maxConcurrent) ||
    (maxConcurrent as number) <= 0 ||
    !Number.isSafeInteger(maxPerDay) ||
    (maxPerDay as number) <= 0
  ) {
    throw failure(3, "serve.json: maxConcurrent and maxPerDay must be positive integers");
  }
  let allowOpen: ServePolicy["allowOpen"] = null;
  if (obj.allowOpen != null) {
    if (typeof obj.allowOpen !== "object" || Array.isArray(obj.allowOpen))
      throw failure(3, "serve.json: allowOpen must be an object");
    const value = obj.allowOpen as Record<string, unknown>;
    const devices = stringArray(value.devices, "allowOpen.devices");
    const openAgents = stringArray(value.agents, "allowOpen.agents");
    if (!openAgents.every((a) => a === "claude" || a === "codex" || a === "agy"))
      throw failure(3, "serve.json: allowOpen.agents contains invalid agent");
    allowOpen = {
      devices,
      agents: openAgents as ("claude" | "codex" | "agy")[],
      cwdRoots: stringArray(value.cwdRoots, "allowOpen.cwdRoots"),
    };
  }
  return {
    allowOpen,
    allowedDevices,
    allowedOps,
    allowedAgents,
    allowedCwdRoots,
    allowWrite: obj.allowWrite,
    maxConcurrent: maxConcurrent as number,
    maxPerDay: maxPerDay as number,
  };
}

function requestStorePath(dir: string, device: string, requestId: string): string {
  const reqDir = ensurePrivateSubdir(dir, "serve-requests");
  const key = createHash("sha256")
    .update(device + "\0" + requestId)
    .digest("hex");
  return join(reqDir, `${key}.json`);
}

type StoredRequest = { fingerprint?: string; response?: ServeResponse };
function readSavedResponse(path: string): StoredRequest | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) return null;
    return {};
  }
  try {
    const value: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return value !== null && typeof value === "object" ? (value as StoredRequest) : {};
  } catch {
    return {};
  } finally {
    closeSync(fd);
  }
}
function reserveRequest(path: string, requestId: string, fingerprint: string): boolean {
  const temp = `${path}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeFileSync(
      fd,
      JSON.stringify({ requestId, fingerprint, state: "running", createdAt: Date.now() }),
    );
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    try {
      linkSync(temp, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    // Why not rethrow: a throw here would replace the reservation outcome (a taken link or EEXIST).
    try {
      unlinkSync(temp);
    } catch {
      /* the temp file is either gone or harmless garbage */
    }
  }
}
function saveResponse(
  path: string,
  requestId: string,
  fingerprint: string,
  response: ServeResponse,
): void {
  atomicWrite(path, JSON.stringify({ requestId, fingerprint, createdAt: Date.now(), response }));
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function readDailyCount(dir: string): number {
  const path = join(ensureState(dir), "serve-daily.json");
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { date?: string; count?: number };
    return data.date === todayKey() && typeof data.count === "number" ? data.count : 0;
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) return 0;
    throw error;
  }
}

function incrementDailyCount(dir: string): void {
  const path = join(ensureState(dir), "serve-daily.json");
  const date = todayKey();
  const count = readDailyCount(dir) + 1;
  atomicWrite(path, JSON.stringify({ date, count }));
}

function isAllowedCwd(cwd: string, allowedRoots: string[]): string | null {
  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    return null;
  }
  for (const root of allowedRoots) {
    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch {
      continue;
    }
    if (
      realCwd === realRoot ||
      realCwd.startsWith(realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`)
    ) {
      return realCwd;
    }
  }
  return null;
}

async function executeAuthorizedRequest(
  req: ServeRequest,
  policy: ServePolicy,
  dir: string,
  env: NodeJS.ProcessEnv,
  state: ServeRuntimeState,
  // The authenticated sender from the transport, never a field of req.
  device: string,
  deps: ServeDeps = {},
): Promise<ServeResponse> {
  const openAllowed = policy.allowOpen !== null && policy.allowOpen.devices.includes(device);
  const workerAllowed =
    policy.allowedDevices.includes(device) && policy.allowedOps.includes(req.op);
  const denied = (error: string, exitCode = 5): ServeResponse => ({
    protocol: 1,
    requestId: req.requestId,
    ok: false,
    error,
    exitCode,
  });
  if (req.op === "open") {
    if (!openAllowed || policy.allowOpen === null) return denied("Device not allowed to open");
    if (!Number.isSafeInteger(req.depth) || req.depth !== 0) return denied("Invalid open depth", 6);
    if (!policy.allowOpen.agents.includes(req.agent as "claude" | "codex" | "agy"))
      return denied(`Agent not allowed: ${String(req.agent)}`);
    if (typeof req.prompt !== "string" || req.prompt === "" || typeof req.cwd !== "string")
      return denied("prompt and cwd are required", 2);
    const cwd = isAllowedCwd(req.cwd, policy.allowOpen.cwdRoots);
    if (cwd === null) return denied(`cwd not in allowOpen.cwdRoots: ${req.cwd}`);
    if (readDailyCount(dir) >= policy.maxPerDay)
      return denied(`maxPerDay (${policy.maxPerDay}) exceeded`);
    incrementDailyCount(dir);
    const result = await (deps.openSession ?? openSession)(
      {
        agent: req.agent!,
        prompt: req.prompt,
        cwd,
        ...(req.model === undefined ? {} : { model: req.model }),
        origin: { kind: "serve", device },
        ...(req.from === "unknown" ? {} : { from: req.from }),
      },
      env,
      dir,
    );
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: true,
      result: result.output,
      exitCode: result.exitCode,
      ...(result.notice === null ? {} : { error: result.notice }),
    };
  }
  const maxDepth = Number(env.CASM_MAX_DEPTH ?? "2");
  if (
    !Number.isSafeInteger(req.depth) ||
    req.depth < 0 ||
    !Number.isSafeInteger(maxDepth) ||
    req.depth >= maxDepth
  ) {
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: false,
      error: `Request depth ${String(req.depth)} is invalid or exceeds CASM_MAX_DEPTH ${maxDepth}`,
      exitCode: 6,
    };
  }
  if (
    !workerAllowed &&
    !(openAllowed && (req.op === "status" || req.op === "send" || req.op === "list"))
  ) {
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: false,
      error: `Operation not allowed by serve.json: ${req.op}`,
      exitCode: 5,
    };
  }
  if (req.op === "list") {
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: true,
      result: [
        ...(workerAllowed ? sessions(dir).map(sessionOutput) : []),
        ...(openAllowed ? (await listOpen(dir, env)).filter((item) => item.handle !== null) : []),
      ],
      exitCode: 0,
    };
  }
  if (req.op === "status" || req.op === "wait") {
    if (!req.targetHandle) {
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: "targetHandle is required",
        exitCode: 2,
      };
    }
    const parsed = parseHandle(req.targetHandle);
    if ("kind" in parsed || parsed.device !== null) {
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: "targetHandle must be local",
        exitCode: 2,
      };
    }
    const openRecord = lookupOpen(req.targetHandle, dir);
    const workerRecord = findRecord(dir, req.targetHandle);
    if (openRecord !== null && workerRecord !== null) return denied("ambiguous handle", 2);
    if (openRecord !== null) {
      if (req.op === "wait")
        return denied("open sessions are not supported by wait/resume/cancel", 2);
      if (!openAllowed) return denied("Device not allowed to access open sessions");
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: true,
        result: await openOutputFor(openRecord, env),
        exitCode: 0,
      };
    }
    if (!workerAllowed) return denied("Device not allowed to access workers");
    if (findRecord(dir, req.targetHandle) === null) {
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: `Session not found: ${req.targetHandle}`,
        exitCode: 2,
      };
    }
    if (req.op === "status") {
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: true,
        result: sessionOutput(status(req.targetHandle, dir)),
        exitCode: 0,
      };
    }
    const waited = await wait(req.targetHandle, req.workerTimeout ?? Infinity, dir);
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: true,
      result: sessionOutput(waited.record),
      exitCode: waited.exitCode,
    };
  }
  if (req.op === "send") {
    if (!req.targetHandle || typeof req.message !== "string") {
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: "targetHandle and message are required",
        exitCode: 2,
      };
    }
    const parsed = parseHandle(req.targetHandle);
    if ("kind" in parsed || parsed.device !== null) {
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: "targetHandle must be local",
        exitCode: 2,
      };
    }
    const openRecord = lookupOpen(req.targetHandle, dir);
    const workerRecord = findRecord(dir, req.targetHandle);
    if (openRecord !== null && workerRecord !== null) return denied("ambiguous handle", 2);
    if (openRecord !== null) {
      if (
        !openAllowed ||
        !policy.allowOpen?.agents.includes(openRecord.agent as "claude" | "codex" | "agy")
      )
        return denied(`Agent not allowed: ${openRecord.agent}`);
    } else {
      if (!workerAllowed) return denied("Device not allowed to access workers");
      if (!policy.allowedAgents.includes(parsed.agent))
        return denied(`Agent not allowed: ${parsed.agent}`);
      if (workerRecord === null) return denied(`Session not found: ${req.targetHandle}`, 2);
    }
    const sendEnv =
      req.from === "unknown"
        ? {
            ...env,
            CASM_SELF: undefined,
            GROK_SESSION_ID: undefined,
            CLAUDE_SESSION_ID: undefined,
            CODEX_THREAD_ID: undefined,
            ANTIGRAVITY_CONVERSATION_ID: undefined,
            OPENCODE_SESSION_ID: undefined,
          }
        : env;
    const res = await (deps.send ?? send)(
      {
        target: req.targetHandle,
        message: req.message,
        origin: { kind: "serve", device },
        ...(req.from === "unknown" ? {} : { from: req.from }),
      },
      sendEnv,
      dir,
    );
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: true,
      result: res.output,
      exitCode: res.exitCode,
    };
  }
  if (req.op === "resume") {
    if (!req.targetHandle || typeof req.prompt !== "string") {
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: "targetHandle and prompt are required",
        exitCode: 2,
      };
    }
    if (lookupOpen(req.targetHandle, dir) !== null)
      return denied("open sessions are not supported by wait/resume/cancel", 2);
    const existing = findRecord(dir, req.targetHandle);
    if (existing === null) {
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: `Session not found: ${req.targetHandle}`,
        exitCode: 2,
      };
    }
    if (!policy.allowedAgents.includes(existing.agent)) {
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: `Agent not allowed: ${existing.agent}`,
        exitCode: 5,
      };
    }
    if (existing.write && !policy.allowWrite) {
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: "write mode is not allowed by serve.json",
        exitCode: 5,
      };
    }
    if (state.activeSpawns >= policy.maxConcurrent) {
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: `maxConcurrent (${policy.maxConcurrent}) exceeded`,
        exitCode: 5,
      };
    }
    if (readDailyCount(dir) >= policy.maxPerDay) {
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: `maxPerDay (${policy.maxPerDay}) exceeded`,
        exitCode: 5,
      };
    }
    state.activeSpawns++;
    incrementDailyCount(dir);
    try {
      const rec = await resume(
        req.targetHandle,
        req.prompt,
        req.workerTimeout ?? 1800,
        {
          ...env,
          CASM_DEPTH: String(req.depth),
          CASM_SELF: req.from === "unknown" ? undefined : req.from,
        },
        dir,
        // The lock wait must not carry a request past its deadline into starting a worker.
        req.deadline,
      );
      return {
        protocol: 1,
        requestId: req.requestId,
        ok: true,
        result: sessionOutput(rec),
        exitCode: rec.status === "done" ? 0 : 1,
      };
    } finally {
      state.activeSpawns--;
    }
  }
  // op === "spawn"
  if (!req.agent || !agents.includes(req.agent) || typeof req.prompt !== "string") {
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: false,
      error: "agent and prompt are required",
      exitCode: 2,
    };
  }
  // claude-cloud creation needs a terminal and a claude.ai sign-in checked only on the caller's
  // machine (docs/usage.md, claude-cloud); it is not served to other devices.
  if (req.agent === "claude-cloud")
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: false,
      error: "claude-cloud is not served to other devices",
      exitCode: 2,
    };
  if (!policy.allowedAgents.includes(req.agent)) {
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: false,
      error: `Agent not allowed: ${req.agent}`,
      exitCode: 5,
    };
  }
  getAdapter(req.agent);
  if (req.mode !== undefined && !isMode(req.mode)) {
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: false,
      error: `Invalid mode: ${String(req.mode)}`,
      exitCode: 2,
    };
  }
  const mode: WorkerMode =
    req.mode ??
    (req.write === false ? "read-only" : req.worktree === false ? "in-place" : "worktree");
  const wantWrite = mode !== "read-only";
  if (wantWrite && !policy.allowWrite) {
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: false,
      error: "write mode is not allowed by serve.json",
      exitCode: 5,
    };
  }
  if (!req.cwd) {
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: false,
      error: "cwd is required for remote spawn",
      exitCode: 5,
    };
  }
  const realCwd = isAllowedCwd(req.cwd, policy.allowedCwdRoots);
  if (realCwd === null) {
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: false,
      error: `cwd not in allowedCwdRoots: ${req.cwd}`,
      exitCode: 5,
    };
  }
  if (state.activeSpawns >= policy.maxConcurrent) {
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: false,
      error: `maxConcurrent (${policy.maxConcurrent}) exceeded`,
      exitCode: 5,
    };
  }
  if (readDailyCount(dir) >= policy.maxPerDay) {
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: false,
      error: `maxPerDay (${policy.maxPerDay}) exceeded`,
      exitCode: 5,
    };
  }
  state.activeSpawns++;
  incrementDailyCount(dir);
  try {
    const rec = await start(
      {
        agent: req.agent,
        prompt: req.prompt,
        mode,
        cwd: realCwd,
        ...(req.model === undefined ? {} : { model: req.model }),
        ...(req.effort === undefined ? {} : { effort: req.effort }),
        ...(req.workerTimeout === undefined ? {} : { timeout: req.workerTimeout }),
      },
      {
        ...env,
        CASM_DEPTH: String(req.depth),
        CASM_SELF: req.from === "unknown" ? undefined : req.from,
      },
      dir,
    );
    return {
      protocol: 1,
      requestId: req.requestId,
      ok: true,
      result: sessionOutput(rec),
      exitCode: rec.status === "failed" ? 1 : 0,
    };
  } finally {
    state.activeSpawns--;
  }
}

export async function handleServeMessage(
  message: {
    message: { deviceId: string; messageId: string };
    from: { deviceId: string };
    body: string;
  },
  serveSessionId: string,
  dir: string,
  env: NodeJS.ProcessEnv,
  state: ServeRuntimeState,
  deps: ServeDeps = {},
): Promise<void> {
  let req: ServeRequest;
  try {
    const parsed = JSON.parse(message.body) as Partial<ServeRequest>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.protocol !== 1 ||
      typeof parsed.requestId !== "string" ||
      !validId(parsed.requestId) ||
      typeof parsed.op !== "string" ||
      typeof parsed.from !== "string"
    ) {
      throw new Error("Malformed serve request");
    }
    req = parsed as ServeRequest;
  } catch (error) {
    const bad: ServeResponse = {
      protocol: 1,
      requestId: message.message.messageId,
      ok: false,
      error: errorMessage(error as Error),
      exitCode: 2,
    };
    deps.report?.(`${message.from.deviceId} から読めない依頼を受けて断った（${bad.error}）`);
    await replyMessage(serveSessionId, message.message, JSON.stringify(bad), randomUUID(), env);
    await ackMessage(serveSessionId, message.message, env);
    return;
  }

  deps.report?.(
    `${message.from.deviceId} の ${req.from} から ${req.op} を受けた（${req.requestId}）`,
  );
  let response: ServeResponse;
  let reservedPath: string | null = null;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([req.op, req.agent, req.targetHandle, req.prompt, req.cwd, req.model]))
    .digest("hex");
  try {
    const policy = loadServePolicy(dir);
    const device = message.from.deviceId;
    const openAllowed = policy?.allowOpen?.devices.includes(device) === true;
    if (policy === null) {
      response = {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: "serve.json is missing; all remote requests denied",
        exitCode: 3,
      };
    } else if (
      !policy.allowedDevices.includes(device) &&
      !(openAllowed && ["open", "status", "send", "list"].includes(req.op))
    ) {
      response = {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        error: `Device not in allowedDevices: ${device}`,
        exitCode: 5,
      };
    } else {
      const path = requestStorePath(dir, device, req.requestId);
      let saved = readSavedResponse(path);
      if (saved === null && reserveRequest(path, req.requestId, fingerprint)) reservedPath = path;
      else if (saved === null) saved = readSavedResponse(path) ?? {};
      if (reservedPath === null) {
        if (saved?.fingerprint !== undefined && saved.fingerprint !== fingerprint)
          response = {
            protocol: 1,
            requestId: req.requestId,
            ok: false,
            exitCode: 2,
            error: "requestId reused with a different request",
          };
        else if (saved?.response) response = saved.response;
        else
          response = {
            protocol: 1,
            requestId: req.requestId,
            ok: false,
            exitCode: 8,
            error: "previous execution result is unknown; not retried",
            recovery:
              "check the device's sessions with casm ls --device <id>, then retry with a new --request-id",
          };
      } else if (
        typeof req.deadline !== "number" ||
        !Number.isFinite(req.deadline) ||
        Date.now() > req.deadline
      ) {
        response = {
          protocol: 1,
          requestId: req.requestId,
          ok: false,
          error: "Request deadline exceeded",
          exitCode: 5,
        };
      } else {
        response = await executeAuthorizedRequest(req, policy, dir, env, state, device, deps);
      }
    }
  } catch (error) {
    const code =
      error instanceof Error && "exitCode" in error && typeof error.exitCode === "number"
        ? error.exitCode
        : 1;
    response = {
      protocol: 1,
      requestId: req.requestId,
      ok: false,
      error: errorMessage(error as Error),
      exitCode: code,
    };
  }
  if (reservedPath !== null) {
    try {
      saveResponse(reservedPath, req.requestId, fingerprint, response);
    } catch {
      response = {
        protocol: 1,
        requestId: req.requestId,
        ok: false,
        exitCode: 8,
        error: "previous execution result is unknown; not retried",
        recovery:
          "check the device's sessions with casm ls --device <id>, then retry with a new --request-id",
      };
    }
  }
  deps.report?.(
    `${req.op} ${req.requestId}: ${response.ok ? "返した" : `断った・失敗した（exit ${response.exitCode ?? 1}: ${response.error ?? ""}）`}`,
  );
  await replyMessage(serveSessionId, message.message, JSON.stringify(response), randomUUID(), env);
  await ackMessage(serveSessionId, message.message, env);
}

export async function pollServeOnce(
  serveSessionId: string,
  dir: string,
  env: NodeJS.ProcessEnv,
  state: ServeRuntimeState,
  deps: ServeDeps = {},
): Promise<number> {
  const inbox = await getInbox(serveSessionId, env);
  let count = 0;
  for (const msg of inbox) {
    await handleServeMessage(msg, serveSessionId, dir, env, state, deps);
    count++;
  }
  return count;
}

export async function runServe(
  options: { pollMs?: number } = {},
  env: NodeJS.ProcessEnv = process.env,
  dir = ensureState(),
  report?: (text: string) => void,
): Promise<void> {
  report?.("torifune の様子を確かめる");
  const health = await checkHealth(env);
  if (!health.ok) throw failure(7, health.reason);

  const session = await registerSession(
    {
      kind: "casm-serve",
      version: "1",
      installationId: "casm-serve",
      nativeSessionId: "casm-serve",
      instanceId: randomUUID(),
      displayName: "casm serve",
      state: "running",
    },
    env,
  );
  const state: ServeRuntimeState = { activeSpawns: 0 };
  const pollMs = options.pollMs ?? 500;
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  report?.(
    `待ち受けを始めた（session ${session.id}、${pollMs} ms ごとに受信箱を見る）。Ctrl-C で止まる`,
  );
  const deps: ServeDeps = report === undefined ? {} : { report };

  const heartbeat = setInterval(() => {
    void updateSession(session.id, { state: "running" }, env).catch(() => {});
  }, 60_000);
  heartbeat.unref();

  try {
    while (!controller.signal.aborted) {
      await pollServeOnce(session.id, dir, env, state, deps);
      if (controller.signal.aborted) break;
      await sleep(pollMs);
    }
  } finally {
    clearInterval(heartbeat);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await updateSession(session.id, { state: "stopped" }, env).catch(() => {});
    report?.("止まった");
  }
}
