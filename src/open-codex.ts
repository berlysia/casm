// Codex open, status and send over the app-server control socket (see codex-appserver.ts).
import { randomUUID } from "node:crypto";
import { checkCodexSocket, connectCodex } from "./codex-appserver.ts";
import type { Connection, RpcOutcome } from "./codex-appserver.ts";
import { validId } from "./handle.ts";
import { openOutput, saveOpenRecord } from "./open-state.ts";
import type { OpenRecord, OpenSendResult, OpenStatus } from "./open-state.ts";
import type { OpenResult } from "./open.ts";
import packageInfo from "../package.json" with { type: "json" };
import { SCHEMA_VERSION, failure, firstLineOfPrompt, hashPrompt } from "./state.ts";

// What the daemon (app-server 0.173.0, test/fixtures/codex.appserver-real-0.173.0.jsonl) answers to
// `thread/read` for a thread that does not exist. Exact match only, with the threadId asked for:
// any other error (an old daemon's -32601, an archived session, a rollout path problem) must not
// read as "gone".
export function threadMissingError(threadId: string): { code: number; message: string } {
  return { code: -32600, message: `thread not loaded: ${threadId}` };
}

const DEFAULT_BUDGET_MS = 30_000;
const NOT_STARTED =
  "codex app-server is not running; start it with `codex app-server daemon start` (use `codex remote-control start` to show sessions in Remote Control)";
const MAYBE_CREATED = "a thread may have been created; check the list in Codex Remote Control";

export function rpcBudget(env: NodeJS.ProcessEnv): number {
  const raw = env.CASM_CODEX_RPC_TIMEOUT_MS;
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return DEFAULT_BUDGET_MS;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : DEFAULT_BUDGET_MS;
}
// Daemon-controlled text reaches the terminal only after JSON escaping of control characters.
function quoted(text: string): string {
  return JSON.stringify(text.slice(0, 500));
}
function describe(outcome: Exclude<RpcOutcome, { ok: true }>): string {
  return outcome.kind === "error" ? `error ${quoted(outcome.message)}` : outcome.kind;
}
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function isMissing(outcome: RpcOutcome, threadId: string): boolean {
  const missing = threadMissingError(threadId);
  return (
    !outcome.ok &&
    outcome.kind === "error" &&
    outcome.code === missing.code &&
    outcome.message === missing.message
  );
}

type Opened =
  | { kind: "ok"; connection: Connection; path: string }
  | { kind: "absent" }
  | { kind: "unsafe"; reason: string }
  | { kind: "failed"; reason: string };
async function openConnection(env: NodeJS.ProcessEnv): Promise<Opened> {
  const check = checkCodexSocket(env);
  if (check.kind !== "ok") return check;
  const connection = await connectCodex(check.path, {
    clientVersion: packageInfo.version,
    budgetMs: rpcBudget(env),
  });
  if ("failed" in connection) return { kind: "failed", reason: connection.failed };
  return { kind: "ok", connection, path: check.path };
}

export async function openCodex(
  // prompt is the user's text (hashed for the record); body is what the session receives.
  options: {
    prompt: string;
    body: string;
    cwd: string;
    model?: string;
    origin?: { device: string; from: string } | null;
  },
  env: NodeJS.ProcessEnv,
  dir: string,
): Promise<OpenResult> {
  const opened = await openConnection(env);
  if (opened.kind === "absent") throw failure(12, NOT_STARTED);
  if (opened.kind === "unsafe") throw failure(3, `Unsafe codex socket: ${quoted(opened.reason)}`);
  if (opened.kind === "failed")
    throw failure(12, `codex app-server connection failed: ${quoted(opened.reason)}`);
  const { connection, path } = opened;
  try {
    const started = await connection.request("thread/start", {
      cwd: options.cwd,
      ...(options.model === undefined ? {} : { model: options.model }),
    });
    if (!started.ok) {
      if (started.kind === "error")
        throw failure(12, `codex thread/start failed: ${quoted(started.message)}`);
      throw failure(12, `codex thread/start ${started.kind}; ${MAYBE_CREATED}`);
    }
    const thread = asRecord(asRecord(started.result)?.thread);
    const threadId = thread?.id;
    if (typeof threadId !== "string" || !validId(threadId))
      throw failure(12, `codex thread/start returned an unusable thread id; ${MAYBE_CREATED}`);

    const record: OpenRecord = {
      schemaVersion: SCHEMA_VERSION,
      kind: "open",
      casmId: randomUUID(),
      agent: "codex",
      nativeId: threadId,
      aliases: [`codex:${threadId}`],
      cwd: options.cwd,
      host: { type: "codex-daemon", socket: path },
      createdAt: Date.now(),
      promptSha256: hashPrompt(options.prompt),
      promptFirstLine: firstLineOfPrompt(options.prompt),
      origin: options.origin ?? null,
    };
    try {
      saveOpenRecord(dir, record, true);
    } catch (error) {
      process.stderr.write(`casm: thread ${threadId} was created but could not be recorded\n`);
      throw error;
    }
    const turn = await connection.request("turn/start", {
      threadId,
      input: [{ type: "text", text: options.body }],
    });
    if (!turn.ok)
      return {
        output: openOutput(record, "unknown"),
        exitCode: 12,
        notice: `thread codex:${threadId} was created but the first instruction is unconfirmed (${describe(turn)})`,
      };
    return { output: openOutput(record, "live"), exitCode: 0, notice: null };
  } finally {
    connection.close();
  }
}

type ThreadRead =
  | { kind: "thread"; statusType: string | null }
  | { kind: "gone" }
  | { kind: "unknown" };
async function readThread(connection: Connection, threadId: string): Promise<ThreadRead> {
  const outcome = await connection.request("thread/read", { threadId });
  if (isMissing(outcome, threadId)) return { kind: "gone" };
  if (!outcome.ok) return { kind: "unknown" };
  const thread = asRecord(asRecord(outcome.result)?.thread);
  if (thread === null) return { kind: "unknown" };
  const status = asRecord(thread.status);
  return { kind: "thread", statusType: typeof status?.type === "string" ? status.type : null };
}

export type CodexStatusResolver = {
  resolve(record: OpenRecord): Promise<OpenStatus>;
  close(): void;
};
// One connection serves every Codex row, so a daemon that never answers costs one budget in total.
export function codexStatusResolver(env: NodeJS.ProcessEnv): CodexStatusResolver {
  let shared: Promise<Connection | null> | null = null;
  const connect = (): Promise<Connection | null> => {
    shared ??= openConnection(env).then((opened) =>
      opened.kind === "ok" ? opened.connection : null,
    );
    return shared;
  };
  return {
    async resolve(record) {
      const threadId = record.nativeId;
      if (threadId === null || !validId(threadId)) return "unknown";
      const connection = await connect();
      if (connection === null) return "unknown";
      const read = await readThread(connection, threadId);
      return read.kind === "thread" ? "live" : read.kind === "gone" ? "gone" : "unknown";
    },
    close() {
      void shared?.then((connection) => connection?.close());
    },
  };
}

function unknownSend(messageId: string, reason: string): OpenSendResult {
  return { output: { route: "live", state: "unknown", messageId }, exitCode: 8, reason };
}
export async function sendCodex(
  record: OpenRecord,
  body: string,
  env: NodeJS.ProcessEnv,
): Promise<OpenSendResult> {
  const threadId = record.nativeId;
  if (threadId === null || !validId(threadId))
    throw failure(3, "Invalid open record: no thread id");
  const opened = await openConnection(env);
  if (opened.kind === "absent") throw failure(7, `live: ${NOT_STARTED}`);
  if (opened.kind === "unsafe") throw failure(3, `Unsafe codex socket: ${quoted(opened.reason)}`);
  // Nothing was sent yet, so a retry is safe: report it as no route rather than unknown.
  if (opened.kind === "failed")
    throw failure(7, `live: codex app-server connection failed: ${quoted(opened.reason)}`);
  const { connection } = opened;
  const messageId = randomUUID();
  const input = [{ type: "text", text: body }];
  try {
    const read = await connection.request("thread/read", { threadId });
    if (isMissing(read, threadId))
      throw failure(7, `live: codex thread ${threadId} no longer exists`);
    if (!read.ok) return unknownSend(messageId, `thread/read: ${describe(read)}; not retried`);
    const thread = asRecord(asRecord(read.result)?.thread);
    const statusType = asRecord(thread?.status)?.type;
    if (thread === null)
      return unknownSend(messageId, "thread/read returned no thread; not retried");

    let steerTarget: string | null = null;
    if (statusType === "idle") {
      // Falls through to turn/start.
    } else if (statusType === "active") {
      const turns = await connection.request("thread/turns/list", { threadId, limit: 1 });
      if (!turns.ok)
        return unknownSend(messageId, `thread/turns/list: ${describe(turns)}; not retried`);
      const result = asRecord(turns.result);
      const list = Array.isArray(result?.data) ? result.data : result?.turns;
      if (!Array.isArray(list)) return unknownSend(messageId, "thread/turns/list returned no list");
      const latest = asRecord(list[0]);
      if (latest !== null && latest.status === "inProgress") {
        if (typeof latest.id !== "string" || !validId(latest.id))
          return unknownSend(messageId, "thread/turns/list returned an unusable turn id");
        steerTarget = latest.id;
      }
    } else if (statusType === "notLoaded") {
      const resumed = await connection.request("thread/resume", { threadId, excludeTurns: true });
      if (!resumed.ok)
        return unknownSend(messageId, `thread/resume: ${describe(resumed)}; not retried`);
    } else {
      return unknownSend(
        messageId,
        `thread status ${quoted(typeof statusType === "string" ? statusType : "")} is not one casm sends to`,
      );
    }
    const sent =
      steerTarget === null
        ? await connection.request("turn/start", { threadId, input })
        : await connection.request("turn/steer", { threadId, expectedTurnId: steerTarget, input });
    if (!sent.ok)
      return unknownSend(
        messageId,
        `${steerTarget === null ? "turn/start" : "turn/steer"}: ${describe(sent)}; not retried`,
      );
    return {
      output: { route: "live", state: "accepted", messageId },
      exitCode: 0,
      reason: null,
    };
  } finally {
    connection.close();
  }
}
