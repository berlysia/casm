import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { getAdapter } from "./adapters/index.ts";
import { envelope, markOpenBody, sender } from "./envelope.ts";
import type { Origin } from "./envelope.ts";
import { parseHandle, hasSyntheticPrefix } from "./handle.ts";
import type { Agent } from "./handle.ts";
import {
  checkHealth,
  resolveSenderSessionId,
  resolveTargetSessionId,
  sendMailboxMessage,
} from "./mailbox.ts";
import { milliseconds, signalGroup } from "./proc.ts";
import { buildRequestId, remoteRpc } from "./remote.ts";
import { sendToOpen } from "./open.ts";
import { findOpenRecord } from "./open-state.ts";
import { currentDepth, ensureState, errorMessage, failure, findRecord } from "./state.ts";
import type { SessionRecord } from "./state.ts";

export type Route = "live" | "mailbox" | "participant";
export type SendOutput = {
  route: Route;
  state: "accepted" | "stored" | "relayed" | "unknown";
  messageId: string;
  reply?: string;
};
export type SendOptions = {
  target: string;
  message: string;
  from?: string;
  via?: "live" | "mailbox";
  wait?: number;
  replyTimeout?: number;
  requestId?: string;
  origin?: Origin;
};
export type SendResult = { output: SendOutput; exitCode: number; reason: string | null };

// options.from is passed raw: the resolved sender is always defined inside an agent's environment
// and would downgrade every agent send to the data mark.
function openBody(options: SendOptions, env: NodeJS.ProcessEnv): string {
  return markOpenBody(options.message, {
    origin: options.origin,
    from: options.from,
    env,
  });
}

function findExecutable(name: string, pathEnv: string | undefined): string | null {
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning PATH entries.
    }
  }
  return null;
}

function resolveTorifuneCommand(
  env: NodeJS.ProcessEnv,
): { command: string; prefixArgs: string[] } | null {
  if (env.CASM_TORIFUNE_BIN) {
    return { command: env.CASM_TORIFUNE_BIN, prefixArgs: [] };
  }
  const onPath = findExecutable("torifune", env.PATH);
  if (onPath !== null) {
    return { command: onPath, prefixArgs: [] };
  }
  const repoEntry = join(
    env.HOME || homedir(),
    "workspace",
    "torifune",
    "packages",
    "device",
    "torifune.ts",
  );
  try {
    accessSync(repoEntry, constants.R_OK);
    return { command: process.execPath, prefixArgs: [repoEntry] };
  } catch {
    return null;
  }
}

async function sendParticipant(options: SendOptions, env: NodeJS.ProcessEnv): Promise<SendResult> {
  if (options.via !== undefined) {
    throw failure(2, "--via cannot be used with @participant targets");
  }
  const participant = options.target.slice(1);
  if (
    !participant ||
    /\s/.test(participant) ||
    [...participant].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  ) {
    throw failure(2, `Invalid participant target: ${options.target}`);
  }
  const cli = resolveTorifuneCommand(env);
  if (cli === null) {
    throw failure(7, "participant: torifune CLI not found");
  }
  const from = sender(options.from, env);
  const body = envelope(options.message, from);
  const messageId = randomUUID();
  const argv = [
    ...cli.prefixArgs,
    "send",
    ...(options.wait === undefined ? [] : ["--wait", String(options.wait)]),
    participant,
    body,
  ];
  const baseTimeout = milliseconds(env, "CASM_SEND_TIMEOUT_MS", 10_000);
  const timeout =
    options.wait === undefined ? baseTimeout : Math.max(baseTimeout, options.wait * 1000 + 5000);

  return await new Promise<SendResult>((resolve) => {
    const child = spawn(cli.command, argv, {
      shell: false,
      detached: true,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
    }, timeout);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (data: string) => {
      stdout += data;
    });
    child.stderr.on("data", (data: string) => {
      stderr = (stderr + data).slice(-2000);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({
        output: { route: "participant", state: "unknown", messageId },
        exitCode: 8,
        reason: error.message,
      });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const ok = !expired && code === 0;
      const trimmed = stdout.trim();
      resolve({
        output: {
          route: "participant",
          state: ok ? "accepted" : "unknown",
          messageId,
          ...(ok && options.wait !== undefined && trimmed !== "" ? { reply: trimmed } : {}),
        },
        exitCode: ok ? 0 : 8,
        reason: ok
          ? null
          : expired
            ? "participant send timed out; delivery is unknown; not retried"
            : stderr.trim() || "torifune send failed; delivery is unknown; not retried",
      });
    });
  });
}

async function sendCodexLive(
  nativeId: string,
  body: string,
  messageId: string,
  childEnv: NodeJS.ProcessEnv,
  timeout: number,
): Promise<SendResult> {
  return await new Promise<SendResult>((resolve) => {
    const child = spawn("codex", ["queue", "--thread", nativeId, "--message", body], {
      shell: false,
      detached: true,
      env: childEnv,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
    }, timeout);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (data: string) => {
      stderr = (stderr + data).slice(-2000);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({
        output: { route: "live", state: "unknown", messageId },
        exitCode: 8,
        reason: error.message,
      });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const accepted = !expired && code === 0;
      resolve({
        output: { route: "live", state: accepted ? "accepted" : "unknown", messageId },
        exitCode: accepted ? 0 : 8,
        reason: accepted
          ? null
          : expired
            ? "live delivery timed out; acceptance is unknown; not retried"
            : stderr || "live connection lost or queue failed; acceptance is unknown; not retried",
      });
    });
  });
}

async function sendOpenCodeLive(
  serverUrl: string,
  nativeId: string,
  body: string,
  messageId: string,
  timeout: number,
): Promise<SendResult> {
  try {
    const res = await fetch(
      `${serverUrl.replace(/\/$/, "")}/api/session/${encodeURIComponent(nativeId)}/prompt`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parts: [{ type: "text", text: body }] }),
        signal: AbortSignal.timeout(timeout),
      },
    );
    if (res.ok) {
      return {
        output: { route: "live", state: "accepted", messageId },
        exitCode: 0,
        reason: null,
      };
    }
    const text = await res.text().catch(() => "");
    return {
      output: { route: "live", state: "unknown", messageId },
      exitCode: 8,
      reason: `opencode live prompt HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
    };
  } catch (error) {
    return {
      output: { route: "live", state: "unknown", messageId },
      exitCode: 8,
      reason: `opencode live delivery failed (${errorMessage(error as Error)}); not retried`,
    };
  }
}

async function sendGrokLive(
  nativeId: string,
  body: string,
  messageId: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<SendResult> {
  return await new Promise<SendResult>((resolve) => {
    const child = spawn("grok", ["agent", "--leader", "stdio"], {
      shell: false,
      detached: true,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    let buf = "";
    let settled = false;
    const finish = (accepted: boolean, reason: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
      resolve({
        output: { route: "live", state: accepted ? "accepted" : "unknown", messageId },
        exitCode: accepted ? 0 : 8,
        reason,
      });
    };
    const timer = setTimeout(() => {
      finish(false, "grok live ACP delivery timed out; acceptance is unknown; not retried");
    }, timeout);

    const writeRpc = (msg: object) => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (data: string) => {
      stderr = (stderr + data).slice(-2000);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: { id?: number; error?: { message?: string } };
        try {
          msg = JSON.parse(line) as { id?: number; error?: { message?: string } };
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            finish(false, msg.error.message ?? "grok ACP initialize failed");
            return;
          }
          writeRpc({
            jsonrpc: "2.0",
            id: 2,
            method: "session/load",
            params: { sessionId: nativeId },
          });
        } else if (msg.id === 2) {
          if (msg.error) {
            finish(false, msg.error.message ?? "grok ACP session/load failed");
            return;
          }
          writeRpc({
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId: nativeId, prompt: [{ type: "text", text: body }] },
          });
        } else if (msg.id === 3) {
          if (msg.error) {
            finish(false, msg.error.message ?? "grok ACP session/prompt failed");
            return;
          }
          finish(true, null);
          return;
        }
      }
    });
    child.once("error", (error) => finish(false, error.message));
    child.once("close", (code) => {
      if (!settled) {
        finish(
          false,
          stderr.trim() || `grok ACP exited (${String(code)}) before prompt ack; not retried`,
        );
      }
    });
    writeRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1, clientInfo: { name: "casm", version: "0.0.0" } },
    });
  });
}

async function tryLive(
  agent: Agent,
  nativeId: string | null,
  body: string,
  messageId: string,
  record: SessionRecord | null,
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<{ available: false; reason: string } | { available: true; result: SendResult }> {
  const adapter = getAdapter(agent);
  if (!adapter.capabilities.enabled.live) {
    return { available: false, reason: `live: not supported by ${agent} in this build` };
  }
  if (nativeId === null) {
    return { available: false, reason: "live: nativeId is not available yet" };
  }
  if (agent === "codex") {
    const childEnv =
      record !== null && record.workerHome !== null
        ? { ...env, CODEX_HOME: record.workerHome }
        : env;
    return {
      available: true,
      result: await sendCodexLive(nativeId, body, messageId, childEnv, timeout),
    };
  }
  if (agent === "opencode") {
    const serverUrl = env.CASM_OPENCODE_SERVER || env.OPENCODE_SERVER;
    if (!serverUrl) {
      return { available: false, reason: "live: OPENCODE_SERVER is not set" };
    }
    return {
      available: true,
      result: await sendOpenCodeLive(serverUrl, nativeId, body, messageId, timeout),
    };
  }
  if (agent === "grok") {
    return { available: true, result: await sendGrokLive(nativeId, body, messageId, env, timeout) };
  }
  return { available: false, reason: `live: not supported by ${agent} in this build` };
}

async function tryMailbox(
  agent: Agent,
  nativeId: string | null,
  from: string,
  body: string,
  messageId: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<{ available: false; reason: string } | { available: true; result: SendResult }> {
  const adapter = getAdapter(agent);
  if (!adapter.capabilities.enabled.mailbox) {
    return { available: false, reason: `mailbox: not supported by ${agent}` };
  }
  if (nativeId === null) {
    return { available: false, reason: "mailbox: nativeId is not available yet" };
  }
  const health = await checkHealth(env, timeout);
  if (!health.ok) {
    return { available: false, reason: health.reason };
  }
  try {
    const target = await resolveTargetSessionId(agent, nativeId, env, timeout);
    if (!target.ok) {
      return { available: false, reason: target.reason };
    }
    const fromSessionId = await resolveSenderSessionId(from, env, timeout);
    await sendMailboxMessage(
      { fromSessionId, toSessionId: target.sessionId, body, messageId },
      env,
      timeout,
    );
    return {
      available: true,
      result: {
        output: { route: "mailbox", state: "stored", messageId },
        exitCode: 0,
        reason: null,
      },
    };
  } catch (error) {
    return {
      available: false,
      reason: `mailbox: delivery failed (${errorMessage(error as Error)})`,
    };
  }
}

export async function send(
  options: SendOptions,
  env: NodeJS.ProcessEnv = process.env,
  dir = ensureState(),
): Promise<SendResult> {
  if (options.target.startsWith("@")) {
    return await sendParticipant(options, env);
  }
  const target = parseHandle(options.target);
  const from = sender(options.from, env);
  const timeout = milliseconds(env, "CASM_SEND_TIMEOUT_MS", 10_000);

  if ("kind" in target) {
    if (options.via === "live") {
      throw failure(7, `live: not supported for tf: remote handles (${options.target})`);
    }
    const health = await checkHealth(env, timeout);
    if (!health.ok) throw failure(7, health.reason);
    const fromSessionId = await resolveSenderSessionId(from, env, timeout);
    const messageId = options.requestId ? buildRequestId(options.requestId) : randomUUID();
    const body = envelope(options.message, from);
    try {
      const sent = await sendMailboxMessage(
        {
          fromSessionId,
          toDeviceId: target.device,
          toSessionId: target.sessionId,
          body,
          messageId,
        },
        env,
        timeout,
      );
      const state = sent.delivery.deviceSavedAt !== null ? "stored" : "relayed";
      return { output: { route: "mailbox", state, messageId }, exitCode: 0, reason: null };
    } catch (error) {
      throw failure(7, `mailbox: remote delivery failed (${errorMessage(error as Error)})`);
    }
  }

  if (target.device !== null) {
    const replyTimeout = options.replyTimeout ?? 60;
    const requestId = buildRequestId(options.requestId);
    const depth = currentDepth(env);
    const rpc = await remoteRpc(
      target.device,
      {
        protocol: 1,
        requestId,
        op: "send",
        targetHandle: `${target.agent}:${target.nativeId}`,
        message: options.message,
        from,
        deadline: Date.now() + replyTimeout * 1000,
        depth,
      },
      replyTimeout,
      env,
      timeout,
    );
    if (rpc.timedOut) {
      return {
        output: { route: "mailbox", state: "unknown", messageId: requestId },
        exitCode: 8,
        reason: "remote send reply timed out; acceptance is unknown; not retried",
      };
    }
    if (!rpc.response.ok) {
      throw failure(7, rpc.response.error ?? "remote send rejected");
    }
    return {
      output: rpc.response.result as SendOutput,
      exitCode: rpc.response.exitCode ?? 0,
      reason: null,
    };
  }

  const open = findOpenRecord(dir, options.target);
  if (open !== null) {
    if (open.schemaVersion > 1)
      throw failure(3, `Unsupported open record schemaVersion ${open.schemaVersion}`);
    if (open.host.type === "agy-host") {
      if (options.via === "mailbox")
        throw failure(7, `mailbox: not supported for agy open sessions (${options.target})`);
      return await sendToOpen(open, openBody(options, env), env, dir);
    }
    if (open.host.type === "codex-daemon") {
      if (options.via === "mailbox")
        throw failure(7, `mailbox: not supported for codex open sessions (${options.target})`);
      return await sendToOpen(open, openBody(options, env), env, dir);
    }
    if (options.via === "live")
      throw failure(7, `live: not supported for open sessions (${options.target})`);
    const attempt = await tryMailbox(
      target.agent,
      open.nativeId,
      from,
      openBody(options, env),
      randomUUID(),
      env,
      timeout,
    );
    if (attempt.available) return attempt.result;
    throw failure(7, attempt.reason);
  }
  getAdapter(target.agent);
  const record = findRecord(dir, options.target);
  const nativeId =
    record?.nativeId ?? (hasSyntheticPrefix(target.nativeId) ? null : target.nativeId);
  const body = envelope(options.message, from);
  const messageId = randomUUID();
  const reasons: string[] = [];

  for (const candidate of options.via === undefined
    ? (["live", "mailbox"] as const)
    : [options.via]) {
    if (candidate === "live") {
      const attempt = await tryLive(target.agent, nativeId, body, messageId, record, env, timeout);
      if (attempt.available) return attempt.result;
      reasons.push(attempt.reason);
    } else {
      const attempt = await tryMailbox(target.agent, nativeId, from, body, messageId, env, timeout);
      if (attempt.available) return attempt.result;
      reasons.push(attempt.reason);
    }
  }
  throw failure(7, reasons.join("\n"));
}
