// Client for the Codex app-server control socket: JSON-RPC over a hand-written WebSocket on a unix
// socket. A leaf module (node built-ins only) so open, status and send share one connection shape.
// Why not a WebSocket library: casm has no runtime dependencies, and the client needs only text
// frames over a local socket.
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export type SocketCheck =
  | { kind: "ok"; path: string }
  | { kind: "absent" }
  | { kind: "unsafe"; reason: string };
export type RpcOutcome =
  | { ok: true; result: unknown }
  | { ok: false; kind: "error"; code: number; message: string }
  | { ok: false; kind: "timeout" | "closed" };
export type Connection = {
  request(method: string, params: unknown): Promise<RpcOutcome>;
  close(): void;
};

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_HANDSHAKE_BYTES = 64 * 1024;
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

type Stats = NonNullable<ReturnType<typeof lstatSync>>;
const lstat = (path: string): Stats => lstatSync(path);
const stat = (path: string): Stats => statSync(path);
const realpath = (path: string): string => realpathSync(path);
const writable = (info: Stats): boolean => (Number(info.mode) & 0o022) !== 0;
class Verdict extends Error {
  result: SocketCheck;
  constructor(result: SocketCheck) {
    super("socket check verdict");
    this.result = result;
  }
}
const unsafe = (reason: string): Verdict => new Verdict({ kind: "unsafe", reason });

// ENOENT at any step is absent (a daemon restart can remove the target mid-check); anything
// else is unsafe. Nothing is thrown out of checkCodexSocket.
function look<T>(path: string, step: string, read: (path: string) => T): T {
  try {
    return read(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Verdict({ kind: "absent" });
    throw unsafe(`${step} failed for ${path}: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
  }
}

// Why not check the peer: Node cannot read the uid of the process behind a unix socket, so the
// ownership and permissions of the directories that hold the socket are the only defense.
export function checkCodexSocket(
  env: NodeJS.ProcessEnv,
  uid: number = process.getuid?.() ?? -1,
): SocketCheck {
  const configured = env.CODEX_HOME;
  const home =
    configured === undefined || configured === ""
      ? join(env.HOME || homedir(), ".codex")
      : configured;
  // A relative CODEX_HOME would pick the socket by the caller's cwd.
  if (!isAbsolute(home)) return { kind: "unsafe", reason: `CODEX_HOME is not absolute: ${home}` };
  const directory = join(home, "app-server-control");
  const link = join(directory, "app-server-control.sock");
  try {
    const parent = look(directory, "lstat", lstat);
    if (parent.isSymbolicLink() || !parent.isDirectory())
      throw unsafe(`${directory} is not a plain directory`);
    if (parent.uid !== uid) throw unsafe(`owner check: ${directory} is owned by another user`);
    if (writable(parent))
      throw unsafe(`permission check: ${directory} is writable by group or others`);
    const linkStat = look(link, "lstat", lstat);
    if (linkStat.uid !== uid) throw unsafe(`owner check: ${link} is owned by another user`);
    const target = look(link, "realpath", realpath);
    const targetStat = look(target, "stat", stat);
    if (!targetStat.isSocket()) throw unsafe(`${target} is not a socket`);
    if (targetStat.uid !== uid) throw unsafe(`owner check: ${target} is owned by another user`);
    const targetParent = dirname(target);
    const ancestors = new Set<string>();
    for (const start of [look(directory, "realpath", realpath), target]) {
      for (let path = dirname(start); ; path = dirname(path)) {
        ancestors.add(path);
        if (path === dirname(path)) break;
      }
    }
    for (const path of ancestors) {
      const info = look(path, "lstat", lstat);
      if (path === targetParent) {
        // Even a sticky directory is refused: anyone could claim the name once the socket is gone.
        if (info.uid !== uid)
          throw unsafe(`owner check: ${path} (parent of the socket) is not owned by this user`);
        if (writable(info))
          throw unsafe(`permission check: ${path} is writable by group or others`);
        continue;
      }
      if (info.uid !== uid && info.uid !== 0)
        throw unsafe(`owner check: ${path} is owned by another user`);
      if (writable(info) && !(info.uid === 0 && (Number(info.mode) & 0o1000) !== 0))
        throw unsafe(`permission check: ${path} is writable by group or others`);
    }
    return { kind: "ok", path: target };
  } catch (error) {
    if (error instanceof Verdict) return error.result;
    return { kind: "unsafe", reason: `unexpected failure: ${(error as Error).message}` };
  }
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.from(payload);
  for (let index = 0; index < masked.length; index++) masked[index]! ^= mask[index % 4]!;
  return Buffer.concat([header, mask, masked]);
}

type Pending = { resolve: (outcome: RpcOutcome) => void };
type ConnectOptions = { clientVersion: string; budgetMs: number };

export function connectCodex(
  path: string,
  options: ConnectOptions,
): Promise<Connection | { failed: string }> {
  return new Promise((resolveConnect) => {
    const pending = new Map<number, Pending>();
    const key = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1")
      .update(key + WEBSOCKET_GUID)
      .digest("base64");
    let socket: Socket | null = null;
    let phase: "connecting" | "handshake" | "open" | "ended" = "connecting";
    let endedBy: "timeout" | "closed" = "closed";
    let timer: NodeJS.Timeout | null = null;
    let nextId = 1;
    let announced = false;
    const announce = (value: Connection | { failed: string }): void => {
      if (announced) return;
      announced = true;
      resolveConnect(value);
    };
    let buffer: Buffer = Buffer.alloc(0);
    let fragments: Buffer[] = [];
    let fragmentBytes = 0;

    const failPending = (kind: "timeout" | "closed"): void => {
      const waiting = [...pending.values()];
      pending.clear();
      for (const entry of waiting) entry.resolve({ ok: false, kind });
    };
    // Every way a connection ends goes through here: socket destroyed, timer cleared, waiters woken.
    const end = (kind: "timeout" | "closed", reason: string): void => {
      if (phase === "ended") return;
      phase = "ended";
      endedBy = kind;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      socket?.destroy();
      failPending(kind);
      announce({ failed: reason });
    };
    const send = (opcode: number, payload: Buffer): void => {
      if (phase === "ended" || socket === null) return;
      try {
        socket.write(encodeFrame(opcode, payload));
      } catch {
        end("closed", "write failed");
      }
    };
    const sendJson = (value: unknown): void => send(1, Buffer.from(JSON.stringify(value), "utf8"));

    const handleMessage = (text: string): void => {
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof message !== "object" || message === null || Array.isArray(message)) return;
      const body = message as Record<string, unknown>;
      const hasId = typeof body.id === "number" || typeof body.id === "string";
      if ("method" in body) {
        // A request from the server (approvals included) is never granted; a notification is dropped.
        if (hasId)
          sendJson({ id: body.id, error: { code: -32601, message: "not supported by casm" } });
        return;
      }
      if (typeof body.id !== "number") return;
      const entry = pending.get(body.id);
      if (entry === undefined) return;
      if ("error" in body && typeof body.error === "object" && body.error !== null) {
        const error = body.error as Record<string, unknown>;
        pending.delete(body.id);
        entry.resolve({
          ok: false,
          kind: "error",
          code: typeof error.code === "number" ? error.code : 0,
          message: typeof error.message === "string" ? error.message : "",
        });
      } else if ("result" in body) {
        pending.delete(body.id);
        entry.resolve({ ok: true, result: body.result });
      }
    };

    // Returns false when the stream cannot continue.
    const parseFrames = (): boolean => {
      for (;;) {
        if (buffer.length < 2) return true;
        const first = buffer[0]!;
        const second = buffer[1]!;
        const fin = (first & 0x80) !== 0;
        const opcode = first & 0x0f;
        if ((first & 0x70) !== 0) return false;
        if ((second & 0x80) !== 0) return false; // servers must not mask
        let length = BigInt(second & 0x7f);
        let offset = 2;
        if (length === 126n) {
          if (buffer.length < 4) return true;
          length = BigInt(buffer.readUInt16BE(2));
          offset = 4;
        } else if (length === 127n) {
          if (buffer.length < 10) return true;
          length = buffer.readBigUInt64BE(2);
          offset = 10;
        }
        // Checked at header time so a huge declared length never waits for its body.
        if (length > BigInt(MAX_FRAME_BYTES)) return false;
        const size = Number(length);
        const control = opcode >= 8;
        if (control && (!fin || size > 125)) return false;
        if (!control && fragmentBytes + size > MAX_FRAME_BYTES) return false;
        if (buffer.length < offset + size) return true;
        const payload = buffer.subarray(offset, offset + size);
        buffer = buffer.subarray(offset + size);
        if (opcode === 8) {
          end("closed", "closed by server");
          return false;
        }
        if (opcode === 9) {
          send(10, Buffer.from(payload));
          continue;
        }
        if (opcode === 10) continue;
        if (opcode === 1) {
          if (fragments.length > 0) return false;
        } else if (opcode === 0) {
          if (fragments.length === 0) return false;
        } else return false;
        fragments.push(Buffer.from(payload));
        fragmentBytes += size;
        if (fin) {
          const text = Buffer.concat(fragments).toString("utf8");
          fragments = [];
          fragmentBytes = 0;
          handleMessage(text);
        }
      }
    };

    const onOpenData = (): void => {
      if (!parseFrames()) end("closed", "protocol error");
    };

    const request = (method: string, params: unknown): Promise<RpcOutcome> => {
      if (phase === "ended") return Promise.resolve({ ok: false, kind: endedBy });
      return new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, { resolve });
        sendJson({ id, method, params });
      });
    };
    const connection: Connection = {
      request,
      close: () => end("closed", "closed by caller"),
    };

    const finishHandshake = async (): Promise<void> => {
      const hello = await request("initialize", {
        clientInfo: { name: "casm", title: null, version: options.clientVersion },
        capabilities: null,
      });
      if (!hello.ok) {
        const kind = hello.kind === "error" ? "closed" : hello.kind;
        end(kind, hello.kind === "error" ? `initialize rejected: ${hello.message}` : hello.kind);
        return;
      }
      if (phase !== "open") return;
      sendJson({ method: "initialized" });
      announce(connection);
    };

    timer = setTimeout(() => end("timeout", "timeout"), options.budgetMs);

    const onHandshakeData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const stop = buffer.indexOf("\r\n\r\n");
      if (stop < 0) {
        if (buffer.length > MAX_HANDSHAKE_BYTES) end("closed", "handshake too large");
        return;
      }
      const head = buffer.subarray(0, stop).toString("latin1").split("\r\n");
      buffer = buffer.subarray(stop + 4);
      const status = /^HTTP\/1\.1 (\d{3})/.exec(head[0] ?? "");
      if (status?.[1] !== "101") {
        end("closed", `upgrade refused: ${head[0]?.slice(0, 80) ?? ""}`);
        return;
      }
      const headers = new Map<string, string>();
      for (const line of head.slice(1)) {
        const colon = line.indexOf(":");
        if (colon > 0)
          headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
      if (headers.get("sec-websocket-accept") !== expectedAccept) {
        end("closed", "bad Sec-WebSocket-Accept");
        return;
      }
      phase = "open";
      void finishHandshake();
      if (buffer.length > 0) onOpenData();
    };

    const raw = createConnection({ path });
    socket = raw;
    raw.on("connect", () => {
      phase = "handshake";
      raw.write(
        [
          "GET / HTTP/1.1",
          "Host: localhost",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n"),
      );
    });
    raw.on("data", (chunk) => {
      if (phase === "handshake") onHandshakeData(chunk);
      else if (phase === "open") {
        buffer = Buffer.concat([buffer, chunk]);
        onOpenData();
      }
    });
    raw.on("error", (error) => end("closed", `socket error: ${error.message}`));
    raw.on("end", () => end("closed", "closed by server"));
    raw.on("close", () => end("closed", "closed by server"));
  });
}
