import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type {
  TorifuneMessage,
  TorifunePeer,
  TorifunePeerDirectory,
  TorifuneRemoteSession,
  TorifuneSession,
} from "../src/mailbox.ts";

export type FakeTorifuneOptions = {
  protocolVersion?: number;
  deviceId?: string;
  remoteConfirmed?: boolean;
  peers?: TorifunePeer[];
  remoteDevices?: TorifunePeerDirectory[];
  remoteSessions?: TorifuneRemoteSession[];
  onRemoteMessage?: (msg: {
    fromSessionId: string;
    toDeviceId: string;
    toSessionId: string;
    body: string;
    messageId: string;
  }) => void | Promise<void>;
};

export type FakeTorifune = {
  home: string;
  socketPath: string;
  deviceId: string;
  sessions: TorifuneSession[];
  sentMessages: unknown[];
  pushInbox: (sessionId: string, msg: TorifuneMessage) => void;
  close: () => Promise<void>;
};

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function replyJson(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(text)),
  });
  res.end(text);
}

export async function startFakeTorifune(
  home: string,
  options: FakeTorifuneOptions = {},
): Promise<FakeTorifune> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const socketPath = join(home, "device.sock");
  const deviceId = options.deviceId ?? "dev-local";
  const sessions: TorifuneSession[] = [];
  const inboxes = new Map<string, TorifuneMessage[]>();
  const sentMessages: unknown[] = [];
  const peers = options.peers ?? [];
  const remoteDevices = options.remoteDevices ?? [];
  const remoteSessions = options.remoteSessions ?? [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://device.local");
    const method = req.method ?? "GET";
    const path = url.pathname;
    const body = method === "POST" || method === "PATCH" ? await readBody(req) : {};

    if (method === "GET" && path === "/v1/health") {
      replyJson(res, 200, {
        ok: true,
        result: { version: options.protocolVersion ?? 1, deviceId },
      });
      return;
    }
    if (method === "GET" && path === "/v1/sessions") {
      replyJson(res, 200, { ok: true, result: { items: sessions, nextCursor: null } });
      return;
    }
    if (method === "POST" && path === "/v1/sessions") {
      const harness = body.harness as TorifuneSession["harness"];
      const session: TorifuneSession = {
        id: randomUUID(),
        deviceId,
        harness,
        nativeSessionId: String(body.nativeSessionId ?? ""),
        displayName: String(body.displayName ?? ""),
        state: String(body.state ?? "running"),
        lastObservedAt: new Date().toISOString(),
        projectRef: null,
        parentSessionId: (body.parentSessionId as string | null) ?? null,
      };
      sessions.push(session);
      inboxes.set(session.id, []);
      replyJson(res, 201, { ok: true, result: session });
      return;
    }
    const patchMatch = /^\/v1\/sessions\/([^/]+)$/.exec(path);
    if (method === "PATCH" && patchMatch) {
      const target = sessions.find((s) => s.id === patchMatch[1]);
      if (!target) {
        replyJson(res, 404, { ok: false, error: { code: "not_found", message: "not found" } });
        return;
      }
      if (typeof body.state === "string") target.state = body.state;
      target.lastObservedAt = new Date().toISOString();
      replyJson(res, 200, { ok: true, result: target });
      return;
    }
    if (method === "POST" && path === "/v1/messages") {
      sentMessages.push(body);
      const messageId = String(body.messageId ?? randomUUID());
      const fromSessionId = String(body.fromSessionId);
      const toSessionId = String(body.toSessionId);
      const toDeviceId = typeof body.toDeviceId === "string" ? body.toDeviceId : deviceId;
      const now = new Date().toISOString();
      const msg: TorifuneMessage = {
        message: { deviceId, messageId },
        from: {
          deviceId,
          sessionId: fromSessionId,
          harness: { kind: "casm", installationId: "casm", nativeSessionId: "casm" },
        },
        to: { deviceId: toDeviceId, sessionId: toSessionId },
        contentType: "text/plain",
        body: String(body.body ?? ""),
        replyTo: null,
        createdAt: now,
        delivery: {
          localSavedAt: now,
          deviceSavedAt: toDeviceId === deviceId || options.remoteConfirmed ? now : null,
          adapterAcceptedAt: null,
          acknowledgedAt: null,
        },
      };
      if (toDeviceId === deviceId) {
        const list = inboxes.get(toSessionId) ?? [];
        list.push(msg);
        inboxes.set(toSessionId, list);
      } else if (options.onRemoteMessage) {
        await options.onRemoteMessage({
          fromSessionId,
          toDeviceId,
          toSessionId,
          body: msg.body,
          messageId,
        });
      }
      replyJson(res, 201, { ok: true, result: msg });
      return;
    }
    const inboxMatch = /^\/v1\/sessions\/([^/]+)\/inbox$/.exec(path);
    if (method === "GET" && inboxMatch) {
      const includeAck = url.searchParams.get("includeAcknowledged") === "true";
      const list = (inboxes.get(inboxMatch[1]!) ?? []).filter(
        (m) => includeAck || m.delivery.acknowledgedAt === null,
      );
      replyJson(res, 200, { ok: true, result: { items: list, nextCursor: null } });
      return;
    }
    const replyMatch = /^\/v1\/sessions\/([^/]+)\/reply$/.exec(path);
    if (method === "POST" && replyMatch) {
      sentMessages.push({ kind: "reply", sessionId: replyMatch[1], ...body });
      const ref = body.message as { deviceId: string; messageId: string };
      const now = new Date().toISOString();
      const msg: TorifuneMessage = {
        message: { deviceId, messageId: String(body.messageId ?? randomUUID()) },
        from: {
          deviceId,
          sessionId: replyMatch[1]!,
          harness: {
            kind: "casm-serve",
            installationId: "casm-serve",
            nativeSessionId: "casm-serve",
          },
        },
        to: { deviceId: ref.deviceId, sessionId: "caller" },
        contentType: "text/plain",
        body: String(body.body ?? ""),
        replyTo: ref,
        createdAt: now,
        delivery: {
          localSavedAt: now,
          deviceSavedAt: now,
          adapterAcceptedAt: null,
          acknowledgedAt: null,
        },
      };
      // Deliver reply back to any local session that sent the original message if tracked,
      // or store in the first non-serve session's inbox.
      const senderSession = sessions.find((s) => s.id !== replyMatch[1]);
      if (senderSession) {
        const list = inboxes.get(senderSession.id) ?? [];
        list.push(msg);
        inboxes.set(senderSession.id, list);
      }
      replyJson(res, 201, { ok: true, result: msg });
      return;
    }
    const ackMatch = /^\/v1\/sessions\/([^/]+)\/ack$/.exec(path);
    if (method === "POST" && ackMatch) {
      const ref = body.message as { deviceId: string; messageId: string };
      const list = inboxes.get(ackMatch[1]!) ?? [];
      for (const m of list) {
        if (m.message.deviceId === ref.deviceId && m.message.messageId === ref.messageId) {
          m.delivery.acknowledgedAt = new Date().toISOString();
        }
      }
      replyJson(res, 200, { ok: true, result: { message: ref } });
      return;
    }
    if (method === "GET" && path === "/v1/remote/peers") {
      replyJson(res, 200, { ok: true, result: { peers } });
      return;
    }
    if (method === "GET" && path === "/v1/remote/sessions") {
      const dev = url.searchParams.get("deviceId");
      const items = dev ? remoteSessions.filter((s) => s.deviceId === dev) : remoteSessions;
      const devices = dev ? remoteDevices.filter((d) => d.deviceId === dev) : remoteDevices;
      replyJson(res, 200, {
        ok: true,
        result: { items, nextCursor: null, devices, directory: "ok" },
      });
      return;
    }
    replyJson(res, 404, {
      ok: false,
      error: { code: "not_found", message: `Unknown ${method} ${path}` },
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  chmodSync(socketPath, 0o600);

  return {
    home,
    socketPath,
    deviceId,
    sessions,
    sentMessages,
    pushInbox: (sessionId, msg) => {
      const list = inboxes.get(sessionId) ?? [];
      list.push(msg);
      inboxes.set(sessionId, list);
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
