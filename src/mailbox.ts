import { lstatSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseHandle } from "./handle.ts";
import { errorMessage } from "./state.ts";

export const TORIFUNE_PROTOCOL_VERSION = 1;

export type TorifuneHealth = {
  version: number;
  deviceId: string;
};

export type TorifuneSession = {
  id: string;
  deviceId: string;
  harness: { kind: string; version: string; installationId: string };
  nativeSessionId: string;
  displayName: string;
  state: string;
  lastObservedAt: string;
  projectRef: string | null;
  parentSessionId: string | null;
};

export type TorifuneRemoteSession = {
  sessionId: string;
  deviceId: string;
  harness: { kind: string; version: string | null };
  displayName: string | null;
  state: string;
  lastObservedAt: string | null;
  projectRef: string | null;
  parentSessionId: string | null;
  stale: boolean;
};

export type TorifunePeerDirectory = {
  deviceId: string;
  label: string;
  revision: number;
  generatedAt: number;
  receivedAt: number;
  stale: boolean;
  truncated: boolean;
};

export type TorifunePeer = {
  deviceId: string;
  fingerprint: string;
  certificate?: { label?: string; [key: string]: unknown };
};

export type TorifuneMessage = {
  message: { deviceId: string; messageId: string };
  from: {
    deviceId: string;
    sessionId: string;
    harness: { kind: string; installationId: string; nativeSessionId: string };
  };
  to: { deviceId: string; sessionId: string };
  contentType: string;
  body: string;
  replyTo: { deviceId: string; messageId: string } | null;
  createdAt: string;
  delivery: {
    localSavedAt: string;
    deviceSavedAt: string | null;
    adapterAcceptedAt: string | null;
    acknowledgedAt: string | null;
  };
};

export function torifuneSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const home =
    env.TORIFUNE_DEVICE_HOME ||
    join(
      env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"),
      "torifune",
      "device",
    );
  return join(home, "device.sock");
}

export async function requestTorifune<T>(
  env: NodeJS.ProcessEnv,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: unknown,
  timeoutMs = 10_000,
): Promise<T> {
  const socketPath = torifuneSocketPath(env);
  const info = lstatSync(socketPath, { throwIfNoEntry: false });
  if (info?.isSymbolicLink()) {
    throw new Error(`Unsafe torifune socket (symlink): ${socketPath}`);
  }
  const payload = body === undefined ? null : JSON.stringify(body);
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const req = request(
      {
        socketPath,
        method,
        path,
        agent: false,
        timeout: timeoutMs,
        headers:
          payload === null
            ? undefined
            : {
                "content-type": "application/json; charset=utf-8",
                "content-length": String(Buffer.byteLength(payload)),
              },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = JSON.parse(text) as
              | { ok: true; result: T }
              | { ok: false; error?: { code?: string; message?: string } };
            if (!parsed || typeof parsed !== "object" || !("ok" in parsed)) {
              done(() => reject(new Error("Invalid torifune response envelope")));
              return;
            }
            if (parsed.ok) {
              done(() => resolve(parsed.result));
            } else {
              const code = parsed.error?.code ?? "error";
              const msg = parsed.error?.message ?? `torifune error (${res.statusCode ?? 500})`;
              done(() => reject(new Error(`${code}: ${msg}`)));
            }
          } catch {
            done(() => reject(new Error(`Invalid JSON from torifune (${res.statusCode ?? 0})`)));
          }
        });
        res.on("error", (err) => done(() => reject(err)));
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`torifune request timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => done(() => reject(err)));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export async function checkHealth(
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): Promise<{ ok: true; health: TorifuneHealth } | { ok: false; reason: string }> {
  try {
    const health = await requestTorifune<TorifuneHealth>(
      env,
      "GET",
      "/v1/health",
      undefined,
      timeoutMs,
    );
    if (health.version !== TORIFUNE_PROTOCOL_VERSION) {
      return {
        ok: false,
        reason: `mailbox: torifune protocol version mismatch (expected ${TORIFUNE_PROTOCOL_VERSION}, got ${String(health.version)})`,
      };
    }
    return { ok: true, health };
  } catch (error) {
    return {
      ok: false,
      reason: `mailbox: torifune daemon unavailable (${errorMessage(error as Error)})`,
    };
  }
}

export async function listSessions(
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): Promise<TorifuneSession[]> {
  const items: TorifuneSession[] = [];
  let cursor: string | null = null;
  for (;;) {
    const query: string = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
    const page: { items: TorifuneSession[]; nextCursor: string | null } = await requestTorifune<{
      items: TorifuneSession[];
      nextCursor: string | null;
    }>(env, "GET", `/v1/sessions${query}`, undefined, timeoutMs);
    items.push(...page.items);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return items;
}

export async function registerSession(
  input: {
    kind: string;
    version: string;
    installationId: string;
    nativeSessionId: string;
    instanceId: string;
    displayName: string;
    state: "running" | "idle" | "stopped";
    supported?: string[];
    enabled?: string[];
  },
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): Promise<TorifuneSession> {
  return await requestTorifune<TorifuneSession>(
    env,
    "POST",
    "/v1/sessions",
    {
      harness: {
        kind: input.kind,
        version: input.version,
        installationId: input.installationId,
      },
      nativeSessionId: input.nativeSessionId,
      instanceId: input.instanceId,
      displayName: input.displayName,
      state: input.state,
      supported: input.supported ?? ["mailbox"],
      enabled: input.enabled ?? ["mailbox"],
      projectRef: null,
      parentSessionId: null,
    },
    timeoutMs,
  );
}

export async function updateSession(
  sessionId: string,
  update: { state?: "running" | "idle" | "stopped"; displayName?: string; instanceId?: string },
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): Promise<TorifuneSession> {
  return await requestTorifune<TorifuneSession>(
    env,
    "PATCH",
    `/v1/sessions/${encodeURIComponent(sessionId)}`,
    update,
    timeoutMs,
  );
}

export async function ensureManualSenderSession(
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): Promise<string> {
  const existing = (await listSessions(env, timeoutMs)).find(
    (s) =>
      s.harness.kind === "casm" &&
      s.nativeSessionId === "casm-sender" &&
      s.parentSessionId === null,
  );
  if (existing) return existing.id;
  const created = await registerSession(
    {
      kind: "casm",
      version: "1",
      installationId: "casm-sender",
      nativeSessionId: "casm-sender",
      instanceId: "casm-sender",
      displayName: "casm manual sender",
      state: "running",
    },
    env,
    timeoutMs,
  );
  return created.id;
}

export async function resolveSenderSessionId(
  fromHandle: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): Promise<string> {
  if (fromHandle !== "unknown") {
    try {
      const parsed = parseHandle(fromHandle);
      if (!("kind" in parsed) && parsed.device === null) {
        const matches = (await listSessions(env, timeoutMs)).filter(
          (s) =>
            s.harness.kind === parsed.agent &&
            s.nativeSessionId === parsed.nativeId &&
            s.parentSessionId === null,
        );
        if (matches.length === 1) return matches[0]!.id;
      }
    } catch {
      // Fall back to the casm manual sender session.
    }
  }
  return await ensureManualSenderSession(env, timeoutMs);
}

export async function resolveTargetSessionId(
  agent: string,
  nativeId: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }> {
  const matches = (await listSessions(env, timeoutMs)).filter(
    (s) => s.harness.kind === agent && s.nativeSessionId === nativeId && s.parentSessionId === null,
  );
  if (matches.length === 0) {
    return {
      ok: false,
      reason: `mailbox: no torifune root session found for ${agent}:${nativeId}`,
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: `mailbox: multiple torifune root sessions found for ${agent}:${nativeId}`,
    };
  }
  return { ok: true, sessionId: matches[0]!.id };
}

export async function sendMailboxMessage(
  params: {
    fromSessionId: string;
    toSessionId: string;
    toDeviceId?: string;
    body: string;
    messageId: string;
  },
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): Promise<TorifuneMessage> {
  return await requestTorifune<TorifuneMessage>(
    env,
    "POST",
    "/v1/messages",
    {
      fromSessionId: params.fromSessionId,
      toSessionId: params.toSessionId,
      ...(params.toDeviceId === undefined ? {} : { toDeviceId: params.toDeviceId }),
      contentType: "text/plain",
      body: params.body,
      messageId: params.messageId,
      reference: null,
    },
    timeoutMs,
  );
}

export async function getInbox(
  sessionId: string,
  env: NodeJS.ProcessEnv,
  options: { includeAcknowledged?: boolean; timeoutMs?: number } = {},
): Promise<TorifuneMessage[]> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const items: TorifuneMessage[] = [];
  let cursor: string | null = null;
  for (;;) {
    const params = new URLSearchParams();
    if (options.includeAcknowledged) params.set("includeAcknowledged", "true");
    if (cursor !== null) params.set("cursor", cursor);
    const qs = params.toString();
    const page = await requestTorifune<{ items: TorifuneMessage[]; nextCursor: string | null }>(
      env,
      "GET",
      `/v1/sessions/${encodeURIComponent(sessionId)}/inbox${qs ? `?${qs}` : ""}`,
      undefined,
      timeoutMs,
    );
    items.push(...page.items);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return items;
}

export async function replyMessage(
  sessionId: string,
  message: { deviceId: string; messageId: string },
  body: string,
  messageId: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): Promise<TorifuneMessage> {
  return await requestTorifune<TorifuneMessage>(
    env,
    "POST",
    `/v1/sessions/${encodeURIComponent(sessionId)}/reply`,
    {
      message,
      contentType: "text/plain",
      body,
      messageId,
    },
    timeoutMs,
  );
}

export async function ackMessage(
  sessionId: string,
  message: { deviceId: string; messageId: string },
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): Promise<void> {
  await requestTorifune<unknown>(
    env,
    "POST",
    `/v1/sessions/${encodeURIComponent(sessionId)}/ack`,
    { message },
    timeoutMs,
  );
}

export async function listRemotePeers(
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): Promise<{ peers: TorifunePeer[] }> {
  return await requestTorifune<{ peers: TorifunePeer[] }>(
    env,
    "GET",
    "/v1/remote/peers",
    undefined,
    timeoutMs,
  );
}

export async function listRemoteSessions(
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
  deviceId?: string,
): Promise<{
  items: TorifuneRemoteSession[];
  devices: TorifunePeerDirectory[];
  directory: string;
}> {
  const items: TorifuneRemoteSession[] = [];
  let devices: TorifunePeerDirectory[] = [];
  let directory = "ok";
  let cursor: string | null = null;
  for (;;) {
    const params = new URLSearchParams();
    if (deviceId !== undefined) params.set("deviceId", deviceId);
    if (cursor !== null) params.set("cursor", cursor);
    const qs = params.toString();
    const page = await requestTorifune<{
      items: TorifuneRemoteSession[];
      nextCursor: string | null;
      devices: TorifunePeerDirectory[];
      directory: string;
    }>(env, "GET", `/v1/remote/sessions${qs ? `?${qs}` : ""}`, undefined, timeoutMs);
    items.push(...page.items);
    devices = page.devices;
    directory = page.directory;
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return { items, devices, directory };
}
