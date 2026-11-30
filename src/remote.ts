import { randomUUID } from "node:crypto";
import { validId } from "./handle.ts";
import {
  ackMessage,
  checkHealth,
  ensureManualSenderSession,
  getInbox,
  listRemoteSessions,
  sendMailboxMessage,
} from "./mailbox.ts";
import type { TorifuneRemoteSession } from "./mailbox.ts";
import { milliseconds, sleep } from "./proc.ts";
import type { ServeRequest, ServeResponse } from "./serve.ts";
import { failure } from "./state.ts";

export const SERVE_STALE_MS = 180_000;

export async function findLiveRemoteServe(
  deviceId: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 10_000,
  now = Date.now(),
): Promise<TorifuneRemoteSession | null> {
  const remote = await listRemoteSessions(env, timeoutMs, deviceId);
  for (const session of remote.items) {
    if (
      session.deviceId === deviceId &&
      session.harness.kind === "casm-serve" &&
      session.state !== "stopped" &&
      !session.stale &&
      session.lastObservedAt !== null
    ) {
      const observed = Date.parse(session.lastObservedAt);
      if (Number.isFinite(observed) && now - observed <= SERVE_STALE_MS) {
        return session;
      }
    }
  }
  return null;
}

export async function remoteRpc(
  deviceId: string,
  request: ServeRequest,
  replyTimeoutSec: number,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 10_000,
): Promise<{ timedOut: false; response: ServeResponse } | { timedOut: true; requestId: string }> {
  if (!validId(request.requestId)) {
    throw failure(2, `Invalid requestId: ${request.requestId}`);
  }
  const health = await checkHealth(env, timeoutMs);
  if (!health.ok) throw failure(7, health.reason);

  const serveSession = await findLiveRemoteServe(deviceId, env, timeoutMs);
  if (serveSession === null) {
    throw failure(7, `Remote casm serve is not running or stale on device ${deviceId}`);
  }

  const fromSessionId = await ensureManualSenderSession(env, timeoutMs);
  await sendMailboxMessage(
    {
      fromSessionId,
      toSessionId: serveSession.sessionId,
      toDeviceId: deviceId,
      body: JSON.stringify(request),
      messageId: request.requestId,
    },
    env,
    timeoutMs,
  );

  const pollInterval = milliseconds(env, "CASM_REMOTE_POLL_MS", 50);
  const deadline = Date.now() + replyTimeoutSec * 1000;
  for (;;) {
    const inbox = await getInbox(fromSessionId, env, { timeoutMs });
    for (const msg of inbox) {
      let parsed: ServeResponse | null = null;
      try {
        const candidate = JSON.parse(msg.body) as Partial<ServeResponse>;
        if (candidate && typeof candidate === "object" && candidate.protocol === 1) {
          parsed = candidate as ServeResponse;
        }
      } catch {
        parsed = null;
      }
      if (msg.replyTo?.messageId === request.requestId || parsed?.requestId === request.requestId) {
        await ackMessage(fromSessionId, msg.message, env, timeoutMs);
        if (parsed === null) {
          throw failure(1, `Malformed remote reply for ${request.requestId}`);
        }
        return { timedOut: false, response: parsed };
      }
    }
    if (Date.now() >= deadline) {
      return { timedOut: true, requestId: request.requestId };
    }
    await sleep(Math.min(pollInterval, Math.max(1, deadline - Date.now())));
  }
}

export function buildRequestId(explicit?: string): string {
  if (explicit !== undefined) {
    if (!validId(explicit)) throw failure(2, `Invalid --request-id: ${explicit}`);
    return explicit;
  }
  return randomUUID();
}
