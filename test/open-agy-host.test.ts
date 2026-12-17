import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { describe, it } from "node:test";
import { join } from "node:path";
import { cliPath } from "../src/proc.ts";
import { ensurePrivateSubdir } from "../src/state.ts";
import { agyBox, agyLines, alive, waitFor } from "./fake-agy-stream.ts";
import { needs } from "./requirements.ts";

const needsUnix = await needs("unix-listen");

type Box = Awaited<ReturnType<typeof agyBox>>;
type Started = { child: ChildProcess; id: string; casmId: string; socket: string };
type HostMessage = { conversationId?: string; error?: string };

// Plays the part of `casm open`: starts the host, hands it the request, acknowledges the id.
async function startHost(
  x: Box,
  options: { casmId?: string; ack?: boolean } = {},
): Promise<{ started: Started | null; error: string | null; child: ChildProcess }> {
  const casmId = options.casmId ?? randomUUID();
  const child = spawn(process.execPath, [cliPath, "__open-agy-host", x.box.dir, casmId], {
    shell: false,
    detached: true,
    cwd: x.box.root,
    env: x.box.env,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  child.unref();
  const message = await new Promise<HostMessage>((resolve) => {
    child.once("message", (value: HostMessage) => resolve(value));
    child.once("exit", () => setTimeout(() => resolve({ error: "exited" }), 100));
    child.send({ body: "first" });
  });
  if (message.conversationId === undefined)
    return { started: null, error: message.error ?? "none", child };
  if (options.ack !== false) {
    child.send({ ack: true });
    await new Promise((resolve) => child.once("disconnect", resolve));
  }
  const socket = join(x.box.dir, "s", `${casmId.slice(0, 8)}.sock`);
  return { started: { child, id: message.conversationId, casmId, socket }, error: null, child };
}
async function request(path: string, payload: string): Promise<string> {
  const socket = connect(path);
  let reply = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => (reply += chunk));
  socket.on("error", () => {});
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  socket.write(payload);
  await new Promise<void>((resolve) => socket.once("close", () => resolve()));
  return reply;
}
const send = (path: string, body: string): Promise<string> =>
  request(path, `${JSON.stringify({ v: 1, body })}\n`);
async function stopHost(started: Started | null, child: ChildProcess): Promise<void> {
  if (child.pid === undefined || !alive(child.pid)) return;
  process.kill(child.pid, "SIGTERM");
  await waitFor(() => !alive(child.pid!), 1500).catch(() => process.kill(child.pid!, "SIGKILL"));
  void started;
}
const userContent = (line: string): string =>
  (JSON.parse(line) as { message: { content: string } }).message.content;

describe("T1: open agy host", { concurrency: true }, () => {
  it("does not follow a symlink planted at the log path", async () => {
    const x = await agyBox();
    const casmId = randomUUID();
    try {
      const open = ensurePrivateSubdir(x.box.dir, "open");
      const target = join(x.box.root, "victim");
      writeFileSync(target, "keep");
      symlinkSync(target, join(open, `${casmId}.log`));
      const { started, error, child } = await startHost(x, { casmId });
      assert.equal(started, null);
      assert.match(error ?? "", /cannot prepare the host/);
      assert.equal(readFileSync(target, "utf8"), "keep");
      assert.deepEqual(agyLines(x.box.env), []);
      await stopHost(started, child);
    } finally {
      await x.stop();
    }
  });
  it("forces an existing 0644 log to 0600", needsUnix, async () => {
    const x = await agyBox();
    const casmId = randomUUID();
    let handle: Awaited<ReturnType<typeof startHost>> | null = null;
    try {
      const open = ensurePrivateSubdir(x.box.dir, "open");
      const file = join(open, `${casmId}.log`);
      writeFileSync(file, "old\n");
      chmodSync(file, 0o644);
      handle = await startHost(x, { casmId });
      assert.notEqual(handle.started, null);
      assert.equal(statSync(file).mode & 0o777, 0o600);
    } finally {
      if (handle) await stopHost(handle.started, handle.child);
      await x.stop();
    }
  });
  it("answers an unknown version with ok:false and writes nothing to agy", needsUnix, async () => {
    const x = await agyBox();
    let handle: Awaited<ReturnType<typeof startHost>> | null = null;
    try {
      handle = await startHost(x);
      const socket = handle.started!.socket;
      const reply = JSON.parse(await request(socket, '{"v":2,"body":"x"}\n')) as { ok: boolean };
      assert.equal(reply.ok, false);
      for (const bad of ["not json\n", '{"v":1,"body":3}\n'])
        assert.equal((JSON.parse(await request(socket, bad)) as { ok: boolean }).ok, false);
      assert.equal((JSON.parse(await send(socket, "y")) as { ok: boolean }).ok, true);
      // Only the first body and the valid request reached agy.
      await waitFor(() => agyLines(x.box.env).length === 2);
      assert.deepEqual(agyLines(x.box.env).map(userContent), ["first", "y"]);
    } finally {
      if (handle) await stopHost(handle.started, handle.child);
      await x.stop();
    }
  });
  it("closes a connection that sends nothing", needsUnix, async () => {
    const x = await agyBox();
    let handle: Awaited<ReturnType<typeof startHost>> | null = null;
    try {
      handle = await startHost(x);
      const began = performance.now();
      const reply = await request(handle.started!.socket, "");
      assert.equal(reply, "");
      // Why 4 s: the box sets the idle limit to 300 ms and a host that never closes would hang until
      // the test timeout, so a ceiling below the 5 s default read timeout separates "closed on idle"
      // from "not closed". A full run once exceeded the old 1500 ms line (1529 ms was seen); the cause
      // is either the wall-clock jump seen on this WSL (+1.64-1.81 s) or load, and is not yet isolated.
      const elapsed = performance.now() - began;
      assert.equal(elapsed < 4000, true, `closed after ${elapsed} ms`);
    } finally {
      if (handle) await stopHost(handle.started, handle.child);
      await x.stop();
    }
  });
  it("answers busy to a fifth simultaneous connection", needsUnix, async () => {
    const x = await agyBox({ CASM_AGY_HOST_READ_TIMEOUT_MS: "3000" });
    let handle: Awaited<ReturnType<typeof startHost>> | null = null;
    const held: ReturnType<typeof connect>[] = [];
    try {
      handle = await startHost(x);
      const path = handle.started!.socket;
      for (let i = 0; i < 4; i++) {
        const socket = connect(path);
        socket.on("error", () => {});
        held.push(socket);
        await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
      }
      // The server counts a connection when it accepts it, so give it a moment to see all four.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const reply = JSON.parse(await request(path, "")) as { ok: boolean; error?: string };
      assert.deepEqual(reply, { ok: false, error: "busy" });
    } finally {
      for (const socket of held) socket.destroy();
      if (handle) await stopHost(handle.started, handle.child);
      await x.stop();
    }
  });
  it("writes requests to agy in the order they were sent", needsUnix, async () => {
    const x = await agyBox();
    let handle: Awaited<ReturnType<typeof startHost>> | null = null;
    try {
      handle = await startHost(x);
      const path = handle.started!.socket;
      assert.equal((JSON.parse(await send(path, "a")) as { ok: boolean }).ok, true);
      assert.equal((JSON.parse(await send(path, "b")) as { ok: boolean }).ok, true);
      await waitFor(() => agyLines(x.box.env).length === 3);
      assert.deepEqual(agyLines(x.box.env).map(userContent), ["first", "a", "b"]);
    } finally {
      if (handle) await stopHost(handle.started, handle.child);
      await x.stop();
    }
  });
});
