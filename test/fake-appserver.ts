// Fake Codex app-server: speaks just enough WebSocket on a unix socket for the casm client. Tests
// choose how each JSON-RPC method is answered. It never touches the real daemon or CODEX_HOME.
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { join } from "node:path";
import { openBox } from "./open-helpers.ts";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export type Rpc = { id?: number | string; method?: string; params?: unknown } & Record<
  string,
  unknown
>;
export type Ctx = {
  send(value: unknown): void;
  reply(id: unknown, result: unknown): void;
  fail(id: unknown, code: number, message: string): void;
  ping(payload?: string): void;
  raw(bytes: Buffer): void;
  destroy(): void;
  close(): void;
};
export type Handler = (message: Rpc, ctx: Ctx) => void;
export type Upgrade = "ok" | "silent" | "status-200" | "bad-accept";
export type FrameInfo = { opcode: number; lengthForm: 7 | 16 | 64; length: number };
export type FakeAppServer = {
  path: string;
  // Every JSON message the client sent, in order (requests, notifications and responses).
  received: Rpc[];
  methods(): string[];
  frames: FrameInfo[];
  pongs: number;
  connections: number;
  closed: number;
  stop(): Promise<void>;
};

// Mirrors the real layout: <home>/app-server-control/app-server-control.sock is a symlink to a
// socket inside a private directory of its own. `socketPath` is where the daemon listens.
export function codexHome(root: string): { home: string; socketPath: string } {
  const home = join(root, "codex-home");
  const directory = join(home, "app-server-control");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(root, "daemon-1000");
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const socketPath = join(target, "daemon.sock");
  symlinkSync(socketPath, join(directory, "app-server-control.sock"));
  return { home, socketPath };
}

function frame(opcode: number, payload: Buffer): Buffer {
  let header: Buffer;
  if (payload.length < 126) header = Buffer.from([0x80 | opcode, payload.length]);
  else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

export type FakeOptions = {
  socketPath: string;
  handlers?: Record<string, Handler>;
  // Called for every request that has no handler.
  fallback?: Handler;
  upgrade?: Upgrade;
  // Runs once the handshake is done, before any request is read.
  onReady?: (ctx: Ctx) => void;
};

// Rejects on a listen error (EINVAL for a path over the unix socket limit, 104 bytes on macOS) so
// the caller's cleanup still runs; a bare `listen(path, resolve)` never settles and the servers
// opened before it keep the test file's process alive.
export function listenOn(server: Server, path: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

export async function startFakeAppServer(options: FakeOptions): Promise<FakeAppServer> {
  const state: FakeAppServer = {
    path: options.socketPath,
    received: [],
    methods: () => state.received.flatMap((m) => (m.method === undefined ? [] : [m.method])),
    frames: [],
    pongs: 0,
    connections: 0,
    closed: 0,
    stop: async () => {},
  };
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    state.connections++;
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      state.closed++;
    });
    socket.on("error", () => {});
    let buffer: Buffer = Buffer.alloc(0);
    let upgraded = false;
    const ctx: Ctx = {
      send: (value) => socket.write(frame(1, Buffer.from(JSON.stringify(value)))),
      reply: (id, result) => ctx.send({ id, result }),
      fail: (id, code, message) => ctx.send({ id, error: { code, message } }),
      ping: (payload = "p") => socket.write(frame(9, Buffer.from(payload))),
      raw: (bytes) => socket.write(bytes),
      destroy: () => socket.destroy(),
      close: () => socket.write(frame(8, Buffer.alloc(0))),
    };
    const dispatch = (message: Rpc): void => {
      state.received.push(message);
      if (message.method === undefined || message.id === undefined) return;
      const handler =
        options.handlers?.[message.method] ??
        (message.method === "initialize"
          ? (m: Rpc, c: Ctx) => c.reply(m.id, { userAgent: "fake" })
          : options.fallback);
      handler?.(message, ctx);
    };
    const readFrames = (): void => {
      for (;;) {
        if (buffer.length < 2) return;
        const opcode = buffer[0]! & 0x0f;
        const masked = (buffer[1]! & 0x80) !== 0;
        let length = buffer[1]! & 0x7f;
        let form: 7 | 16 | 64 = 7;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
          form = 16;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
          form = 64;
        }
        if (!masked) {
          socket.destroy();
          return;
        }
        if (buffer.length < offset + 4 + length) return;
        const mask = buffer.subarray(offset, offset + 4);
        const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
        buffer = buffer.subarray(offset + 4 + length);
        for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
        state.frames.push({ opcode, lengthForm: form, length });
        if (opcode === 10) state.pongs++;
        else if (opcode === 1) dispatch(JSON.parse(payload.toString("utf8")) as Rpc);
      }
    };
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const stop = buffer.indexOf("\r\n\r\n");
        if (stop < 0) return;
        const head = buffer.subarray(0, stop).toString("latin1");
        buffer = buffer.subarray(stop + 4);
        const mode = options.upgrade ?? "ok";
        if (mode === "silent") return;
        upgraded = true;
        const requestKey = /sec-websocket-key:\s*(\S+)/i.exec(head)?.[1] ?? "";
        const accept = createHash("sha1")
          .update(requestKey + GUID)
          .digest("base64");
        if (mode === "status-200") {
          socket.write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        socket.write(
          [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${mode === "bad-accept" ? "AAAA" : accept}`,
            "",
            "",
          ].join("\r\n"),
        );
        options.onReady?.(ctx);
      }
      readFrames();
    });
  });
  await listenOn(server, options.socketPath);
  state.stop = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return state;
}

// A daemon that opens threads and accepts turns. Individual methods can be replaced per test.
export const THREAD_ID = "11111111-aaaa-4bbb-8ccc-222222222222";
export function standardHandlers(overrides: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    "thread/start": (m, c) =>
      c.reply(m.id, { thread: { id: THREAD_ID, status: { type: "idle" } } }),
    "thread/read": (m, c) => c.reply(m.id, { thread: { id: THREAD_ID, status: { type: "idle" } } }),
    "turn/start": (m, c) => c.reply(m.id, { turn: { id: "turn-1", status: "inProgress" } }),
    "turn/steer": (m, c) => c.reply(m.id, { turnId: "turn-1" }),
    "thread/resume": (m, c) =>
      c.reply(m.id, { thread: { id: THREAD_ID, status: { type: "idle" } } }),
    ...overrides,
  };
}

// A sandbox with a fake daemon at the CODEX_HOME the sandbox's casm will look in. HOME and
// CODEX_HOME point inside the sandbox, so the real daemon is never reachable.
export async function codexBox(
  handlers: Record<string, Handler> = {},
  extra: Partial<FakeOptions> = {},
  budgetMs = 500,
) {
  const parts = openBox();
  const { home, socketPath } = codexHome(parts.box.root);
  Object.assign(parts.box.env, {
    CODEX_HOME: home,
    CASM_CODEX_RPC_TIMEOUT_MS: String(budgetMs),
  });
  const daemon = await startFakeAppServer({
    socketPath,
    handlers: standardHandlers(handlers),
    ...extra,
  });
  const recordCount = (): number =>
    parts.openFiles().filter((name) => /^[0-9a-f-]{36}\.json$/.test(name)).length;
  return {
    ...parts,
    daemon,
    recordCount,
    socketPath,
    done: async (): Promise<void> => {
      await daemon.stop();
      parts.box.cleanup();
    },
  };
}
