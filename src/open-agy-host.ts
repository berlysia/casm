// Resident host for `casm open agy`: a detached casm process that owns one
// `agy --remote-control --input-format stream-json` child (stdin kept open, or agy exits) and a
// private control socket that `casm send` writes message lines through.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { Stats } from "node:fs";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { validId } from "./handle.ts";
import type { OpenHost, OpenRecord, OpenSendResult } from "./open-state.ts";
import { ensurePrivateSubdir, failure, processMatches, processStart } from "./state.ts";

const SOCKET_PATH_MAX = 100;
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_CONNECTIONS = 4;
const LINE_BUFFER_MAX = 1024 * 1024;
// Same order of magnitude as the worker logs. Keeping half avoids rewriting the file on every write.
const LOG_MAX_BYTES = 10 * 1024 * 1024;
const LOG_KEEP_BYTES = 5 * 1024 * 1024;
const LOG_TAIL_BYTES = 2048;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_PATTERN = /^[A-Za-z0-9._:/-]+$/;
// Not exported from proc.ts: that module pulls in every adapter, and this one stays below open.ts.
const cliPath = fileURLToPath(new URL("./cli.ts", import.meta.url));

type AgyHostRecord = Extract<OpenHost, { type: "agy-host" }>;

function positiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : fallback;
}
// One line per message. JSON escaping is what keeps a body with newlines or `{"event"` from
// becoming a second protocol line, so first and later messages go through this one function.
function userLine(body: string): string {
  return `${JSON.stringify({ event: "user", message: { role: "user", content: body } })}\n`;
}
// The sock path is short because a unix socket path over ~100 bytes does not bind.
function controlSocketPath(dir: string, casmId: string): string {
  return join(dir, "s", `${casmId.slice(0, 8)}.sock`);
}
function logPath(dir: string, casmId: string): string {
  return join(dir, "open", `${casmId}.log`);
}

type Log = { write(chunk: Buffer): void };
function openLog(path: string): Log {
  const fd = openSync(
    path,
    constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
    0o600,
  );
  // An existing file keeps its mode through open(2), so force it.
  fchmodSync(fd, 0o600);
  let size = fstatSync(fd).size;
  let broken = false;
  return {
    write(chunk) {
      // The log is for diagnosis; the conversation itself stays in agy. Losing it must not stop the host.
      if (broken) return;
      try {
        if (size + chunk.length > LOG_MAX_BYTES) {
          const keep = Buffer.alloc(Math.min(LOG_KEEP_BYTES, size));
          readSync(fd, keep, 0, keep.length, size - keep.length);
          ftruncateSync(fd, 0);
          writeSync(fd, keep);
          size = keep.length;
        }
        let offset = 0;
        while (offset < chunk.length) offset += writeSync(fd, chunk, offset);
        size += chunk.length;
      } catch {
        broken = true;
        try {
          closeSync(fd);
        } catch {
          // Already unusable.
        }
      }
    },
  };
}
function readTail(path: string, bytes: number): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return "";
  }
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(bytes, size));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  // The child is its own process group leader, so agy's helpers go with it.
  try {
    process.kill(-child.pid!, signal);
    return;
  } catch {
    // The group is gone or was never made; fall back to the process itself.
  }
  try {
    child.kill(signal);
  } catch {
    // Already gone.
  }
}
function conversationIdOf(line: string): string | null {
  if (!line.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const message = parsed as { event?: unknown; conversation_id?: unknown; result?: unknown };
  let candidate: unknown;
  if (message.event === "init") candidate = message.conversation_id;
  else if (message.event === "result" && typeof message.result === "object" && message.result)
    candidate = (message.result as { conversation_id?: unknown }).conversation_id;
  return typeof candidate === "string" && validId(candidate) ? candidate : null;
}
function refuse(socket: Socket, error: string): void {
  socket.end(`${JSON.stringify({ ok: false, error })}\n`);
}

// Entry point of the detached host (`casm __open-agy-host <dir> <casmId>`). The request arrives
// over IPC once; the conversation id goes back over IPC and the host waits for the caller's ack
// (sent after the record is saved) before it lets go of the channel.
export async function runAgyHost(dir: string, casmId: string, raw: unknown): Promise<void> {
  const readTimeoutMs = positiveInteger(process.env, "CASM_AGY_HOST_READ_TIMEOUT_MS", 5000);
  const graceMs = positiveInteger(process.env, "CASM_AGY_HOST_KILL_GRACE_MS", 2000);
  let socketPath: string | null = null;
  let cleaned = false;
  let child: ChildProcess | null = null;
  let terminating = false;
  let announced = false;
  let acknowledged = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    if (socketPath !== null) {
      try {
        unlinkSync(socketPath);
      } catch {
        // Already removed.
      }
    }
  };
  const leave = (code: number, error?: string): void => {
    cleanup();
    const exit = (): never => process.exit(code);
    if (error !== undefined && process.send !== undefined && process.connected)
      process.send({ error }, exit);
    else exit();
  };
  const terminate = (): void => {
    if (terminating) return;
    if (child === null) {
      leave(1);
      return;
    }
    terminating = true;
    signalGroup(child, "SIGTERM");
    setTimeout(() => signalGroup(child!, "SIGKILL"), graceMs).unref();
  };
  process.on("SIGTERM", terminate);
  process.on("SIGINT", terminate);

  const request = parseRequest(raw);
  if (!UUID.test(casmId) || request === null) {
    leave(2, "invalid host request");
    return;
  }
  let log: Log;
  const server = createServer();
  try {
    const sockets = ensurePrivateSubdir(dir, "s");
    ensurePrivateSubdir(dir, "open");
    socketPath = join(sockets, `${casmId.slice(0, 8)}.sock`);
    log = openLog(logPath(dir, casmId));
    // Before agy starts: a listen failure after the record is written would leave a session no
    // send could reach.
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath!, resolve);
    });
  } catch (error) {
    leave(1, `cannot prepare the host: ${(error as Error).message}`);
    return;
  }
  server.on("error", () => {});

  child = spawn(
    "agy",
    [
      "--remote-control",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      ...(request.model === undefined ? [] : ["--model", request.model]),
      "-p=",
    ],
    { shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"], env: process.env },
  );
  const agy = child;
  agy.stdin!.on("error", () => {});
  let chain: Promise<void> = Promise.resolve();
  const writeLine = (body: string): Promise<void> => {
    const next = chain.then(
      () =>
        new Promise<void>((resolve, fail) => {
          if (!agy.stdin!.writable) {
            fail(new Error("agy is not running"));
            return;
          }
          agy.stdin!.write(userLine(body), (error) => (error ? fail(error) : resolve()));
        }),
    );
    // A failed write must not poison later requests.
    chain = next.catch(() => {});
    return next;
  };
  void writeLine(request.body).catch(() => {});

  let active = 0;
  server.on("connection", (socket) => {
    if (active >= MAX_CONNECTIONS) {
      refuse(socket, "busy");
      return;
    }
    active += 1;
    socket.on("error", () => socket.destroy());
    const timer = setTimeout(() => socket.destroy(), readTimeoutMs);
    socket.once("close", () => {
      active -= 1;
      clearTimeout(timer);
    });
    let buffer = Buffer.alloc(0);
    let handled = false;
    socket.on("data", (chunk: Buffer) => {
      if (handled) return;
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(10);
      if ((newline === -1 ? buffer.length : newline) > MAX_REQUEST_BYTES) {
        handled = true;
        refuse(socket, "request too large");
        return;
      }
      if (newline === -1) return;
      handled = true;
      clearTimeout(timer);
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
      } catch {
        refuse(socket, "request is not JSON");
        return;
      }
      const message = parsed as { v?: unknown; body?: unknown } | null;
      if (typeof message !== "object" || message === null || message.v !== 1) {
        refuse(socket, "unsupported request version");
        return;
      }
      if (typeof message.body !== "string") {
        refuse(socket, "body must be a string");
        return;
      }
      writeLine(message.body).then(
        () => socket.end(`${JSON.stringify({ ok: true })}\n`),
        (error: Error) => refuse(socket, error.message),
      );
    });
  });

  const decoder = new StringDecoder("utf8");
  let pending = "";
  agy.stdout!.on("data", (chunk: Buffer) => {
    log.write(chunk);
    if (announced) return;
    pending += decoder.write(chunk);
    const lines = pending.split("\n");
    pending = lines.pop()!;
    // A line that never ends must not grow without bound; its tail is parsed as garbage and ignored.
    if (pending.length > LINE_BUFFER_MAX) pending = "";
    for (const line of lines) {
      const id = conversationIdOf(line);
      if (id === null) continue;
      announced = true;
      pending = "";
      process.send?.({ conversationId: id });
      break;
    }
  });
  agy.stderr!.on("data", (chunk: Buffer) => log.write(chunk));
  process.on("message", (message: { ack?: boolean }) => {
    if (message?.ack !== true) return;
    acknowledged = true;
    process.disconnect();
  });
  // The caller is gone (timeout, crash, record failure) before it acknowledged.
  process.on("disconnect", () => {
    if (!acknowledged) terminate();
  });
  agy.once("error", (error) => {
    leave(1, `agy failed to start: ${error.message}`);
  });
  agy.once("close", (code, signal) => {
    if (announced) leave(0);
    else leave(1, `agy exited before reporting a conversation id (${code ?? signal})`);
  });
}
function parseRequest(raw: unknown): { body: string; model?: string } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { body, model } = raw as { body?: unknown; model?: unknown };
  if (typeof body !== "string") return null;
  if (model === undefined || model === null) return { body };
  if (typeof model !== "string" || !MODEL_PATTERN.test(model) || model.startsWith("-")) return null;
  return { body, model };
}

export type AgyHostStarted = {
  kind: "started";
  conversationId: string;
  host: AgyHostRecord;
  acknowledge(): void;
  abort(): void;
};
export type AgyHostFailed = { kind: "failed"; reason: string; logTail: string };

// Starts the host and waits for the conversation id. On success the caller saves the record and
// then calls acknowledge(); calling abort() instead stops the host and its agy.
export async function startAgyHost(options: {
  dir: string;
  casmId: string;
  cwd: string;
  body: string;
  model?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}): Promise<AgyHostStarted | AgyHostFailed> {
  const { dir, casmId } = options;
  const socket = controlSocketPath(dir, casmId);
  if (Buffer.byteLength(socket, "utf8") > SOCKET_PATH_MAX)
    throw failure(3, `control socket path is too long for a unix socket: ${socket}`);
  ensurePrivateSubdir(dir, "s");
  ensurePrivateSubdir(dir, "open");
  const file = logPath(dir, casmId);
  const child = spawn(process.execPath, [cliPath, "__open-agy-host", dir, casmId], {
    shell: false,
    detached: true,
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  type Outcome = { conversationId: string } | { error: string };
  const outcome = await new Promise<Outcome>((resolve) => {
    let settled = false;
    const settle = (value: Outcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      settle({ error: `no conversation id within ${options.timeoutMs} ms` });
    }, options.timeoutMs);
    child.once("error", (error) => settle({ error: `cannot start the host: ${error.message}` }));
    // An error message sent just before the exit may still be on its way.
    child.once("exit", (code, signal) =>
      setTimeout(() => settle({ error: `host exited (${code ?? signal})` }), 100),
    );
    child.on("message", (message: { conversationId?: unknown; error?: unknown }) => {
      if (typeof message.conversationId === "string" && validId(message.conversationId))
        settle({ conversationId: message.conversationId });
      else
        settle({
          error: typeof message.error === "string" ? message.error : "unusable host message",
        });
    });
    child.send({
      body: options.body,
      ...(options.model === undefined ? {} : { model: options.model }),
    });
  });
  const release = (): void => {
    child.unref();
    if (child.connected) child.disconnect();
  };
  if ("error" in outcome) {
    release();
    const logTail = readTail(file, LOG_TAIL_BYTES);
    try {
      unlinkSync(file);
    } catch {
      // The host may not have created it.
    }
    return { kind: "failed", reason: outcome.error, logTail };
  }
  const pid = child.pid!;
  const start = processStart(pid);
  if (start === null) {
    release();
    return {
      kind: "failed",
      reason: "host exited right after start",
      logTail: readTail(file, LOG_TAIL_BYTES),
    };
  }
  return {
    kind: "started",
    conversationId: outcome.conversationId,
    host: { type: "agy-host", pid, processStart: start, controlSocket: socket, logFile: file },
    acknowledge() {
      child.unref();
      if (child.connected) child.send({ ack: true }, () => release());
    },
    abort() {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
      release();
    },
  };
}

function parseReply(reply: string): { ok?: unknown; error?: unknown } | null {
  const end = reply.indexOf("\n");
  if (end === -1) return null;
  try {
    const parsed = JSON.parse(reply.slice(0, end)) as unknown;
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}
function unknownSend(messageId: string, reason: string): OpenSendResult {
  return { output: { route: "live", state: "unknown", messageId }, exitCode: 8, reason };
}
// The stored path is only checked by value; what sits at it may have been swapped since the host
// made it. A symlink or a socket of another user would take the message body somewhere else.
// Why not check the peer: Node cannot read the uid of the process behind a unix socket. Why not
// fstat after connect: the body goes out on connect, so the check has to come first. A same-uid
// replacement is out of scope, and so is another user who can write the state directory's parent.
function checkControlSocket(path: string, uid: number): void {
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A missing socket keeps its existing answers: 7 when the host is gone, else a connect failure.
    if (code === "ENOENT") return;
    throw failure(3, `lstat failed for ${path}: ${code ?? "error"}`);
  }
  if (!info.isSocket()) throw failure(3, `${path} is not a socket`);
  if (info.uid !== uid) throw failure(3, `owner check: ${path} is owned by another user`);
}
export async function sendToAgyHost(
  record: OpenRecord,
  body: string,
  env: NodeJS.ProcessEnv,
  dir: string,
  uid: number = process.getuid?.() ?? -1,
): Promise<OpenSendResult> {
  const host = record.host;
  if (host.type !== "agy-host") throw failure(3, "Invalid open record: not an agy host");
  // A record is a file anyone with the user's rights can edit; its socket path is not trusted
  // to take a message body anywhere else.
  if (host.controlSocket !== controlSocketPath(dir, record.casmId))
    throw failure(3, "Invalid open record: control socket is outside the state directory");
  checkControlSocket(host.controlSocket, uid);
  if (!processMatches(host.pid, host.processStart))
    throw failure(7, "live: agy host is not running");
  const request = `${JSON.stringify({ v: 1, body })}\n`;
  if (Buffer.byteLength(request, "utf8") > MAX_REQUEST_BYTES)
    throw failure(2, "message is too large for an agy open session");
  const timeoutMs = positiveInteger(env, "CASM_SEND_TIMEOUT_MS", 5000);
  const messageId = randomUUID();
  return await new Promise<OpenSendResult>((resolve, reject) => {
    const socket = createConnection(host.controlSocket);
    let connected = false;
    let reply = "";
    let settled = false;
    const finish = (result: OpenSendResult | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      finish(
        connected
          ? unknownSend(messageId, `agy host did not reply within ${timeoutMs} ms; not retried`)
          : failure(7, "live: agy host did not accept the connection"),
      );
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.once("connect", () => {
      connected = true;
      socket.write(request);
    });
    socket.on("error", (error) => {
      finish(
        connected
          ? unknownSend(messageId, `agy host connection failed (${error.message}); not retried`)
          : failure(
              7,
              `live: agy host is not reachable (${(error as NodeJS.ErrnoException).code})`,
            ),
      );
    });
    const settleReply = (): void => {
      const parsed = parseReply(reply);
      if (parsed?.ok === true)
        finish({
          output: { route: "live", state: "accepted", messageId },
          exitCode: 0,
          reason: null,
        });
      else if (parsed?.ok === false)
        finish(
          unknownSend(
            messageId,
            `agy host rejected the request: ${JSON.stringify(String(parsed.error).slice(0, 500))}; not retried`,
          ),
        );
      else finish(unknownSend(messageId, "agy host closed without a reply; not retried"));
    };
    socket.on("data", (chunk: string) => {
      reply += chunk;
      if (reply.includes("\n")) settleReply();
    });
    socket.once("close", () => {
      if (!settled) settleReply();
    });
  });
}
