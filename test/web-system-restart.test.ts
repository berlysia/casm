import assert from "node:assert/strict";
import { once } from "node:events";
import { cpSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { test } from "node:test";
import { registerRuntime } from "../src/project/runtime.ts";
import { createEnrollToken } from "../src/project/web/credentials.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { projectBox } from "./project-helpers.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";

const config = { host: "hub.test", owner: "me", port: 0, httpsPort: 443, notify: { ntfy: null } };
const origin = "https://hub.test";
async function windowBox() {
  const box = projectBox();
  const sourceRoot = join(box.root, "src");
  cpSync(new URL("../src/", import.meta.url), sourceRoot, { recursive: true });
  const handler = await createWebHandler(box.dir, config, { sourceRoot });
  // Exercise Node's response serialization and finish event over an in-memory transport.
  function call(path: string, body?: unknown, onFinish?: (res: ServerResponse) => void) {
    let output = "";
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, cb) {
        output += chunk.toString();
        cb();
      },
    }) as Socket;
    const req = new IncomingMessage(socket);
    req.url = path;
    req.method = body === undefined ? "GET" : "POST";
    req.headers = {
      host: config.host,
      "tailscale-user-login": config.owner,
      origin,
      "content-type": "application/json",
    };
    if (body !== undefined) req.push(Buffer.from(JSON.stringify(body)));
    req.push(null);
    req.complete = true;
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    if (onFinish) res.once("finish", () => onFinish(res));
    const finished = once(res, "finish");
    handler(req, res);
    return {
      res,
      output: () => output,
      async json() {
        await finished;
        return { status: res.statusCode, value: JSON.parse(output.split("\r\n\r\n")[1]!) };
      },
    };
  }
  return { ...box, call, sourceRoot };
}

test(
  "global events send the initial system and push a static-only update",
  { timeout: 8000 },
  async () => {
    const w = await windowBox();
    const stream = w.call("/api/events");
    try {
      const { status, value } = await w.call("/api/system").json();
      assert.equal(status, 200);
      assert.equal(value.web.running, false);
      assert.equal(value.hub.running, false);
      const events = () =>
        [...stream.output().matchAll(/event: system\ndata: (.+)\n\n/g)].map((m) =>
          JSON.parse(m[1]!),
        );
      assert.deepEqual(events(), [value]);
      writeFileSync(join(w.sourceRoot, "project/web/static/style.css"), "body {}");
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const timer = setInterval(() => {
          if (events().length > 1) {
            clearInterval(timer);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(timer);
            reject(new Error("no system event"));
          }
        }, 25);
      });
      const next = events()[1];
      assert.notEqual(next.staticHash, value.staticHash);
      assert.deepEqual(next.web, value.web);
      assert.deepEqual(next.hub, value.hub);
    } finally {
      stream.res.emit("close");
      stream.res.end();
      w.cleanup();
    }
  },
);

test("restart requires a passkey bound to the operation, target and live generation; signals after HTTP 200 finishes", async (t) => {
  const w = await windowBox();
  const manager = { INVOCATION_ID: "test", XPC_SERVICE_NAME: "test" };
  let stopWeb = registerRuntime(w.dir, "web", manager);
  const stopHub = registerRuntime(w.dir, "hub", manager);
  try {
    const passkey = new SoftAuthenticator(config.host, origin);
    const token = createEnrollToken(w.dir);
    const options = await w.call("/api/enroll/options", { token }).json();
    assert.equal(
      (
        await w
          .call("/api/enroll", {
            token,
            name: "test",
            credential: passkey.register(options.value.challenge),
          })
          .json()
      ).status,
      200,
    );
    const challenge = async (target: string) => {
      const result = await w.call("/api/system/restart-challenge", { target }).json();
      assert.equal(result.status, 200);
      return result.value;
    };
    const post = (body: unknown, onFinish?: (res: ServerResponse) => void) =>
      w.call("/api/system/restart", body, onFinish).json();
    const old = await challenge("web");
    stopWeb();
    stopWeb = registerRuntime(w.dir, "web", manager);
    assert.equal(
      (await post({ opId: old.opId, credential: passkey.assert(old.challenge) })).status,
      409,
    );
    const web = await challenge("web");
    const hub = await challenge("hub");
    assert.equal((await post({ opId: web.opId })).status, 400);
    const credential = passkey.assert(web.challenge);
    assert.equal((await post({ opId: hub.opId, credential })).status, 400);
    assert.equal((await post({ opId: web.opId, target: "hub", credential })).status, 400);
    let finished = false;
    const signal = t.mock.method(process, "kill", (pid: number, sig: string) => {
      assert.equal(pid, process.pid);
      assert.equal(sig, "SIGTERM");
      assert.ok(finished);
      return true;
    });
    const result = await post({ opId: web.opId, credential }, (res) => {
      finished = res.writableFinished && res.statusCode === 200;
    });
    assert.deepEqual(result.value, { ok: true, opId: web.opId, target: "web", mode: "managed" });
    assert.equal(signal.mock.callCount(), 1);
    assert.equal((await post({ opId: web.opId, credential })).status, 400);
    const status = () => w.call("/api/system/restart/" + web.opId).json();
    assert.equal((await status()).value.state, "pending");
    const again = await challenge("web");
    assert.equal(
      (await post({ opId: again.opId, credential: passkey.assert(again.challenge) })).status,
      409,
    );
    stopWeb();
    stopWeb = registerRuntime(w.dir, "web", manager);
    assert.deepEqual((await status()).value, { opId: web.opId, target: "web", state: "done" });
  } finally {
    stopWeb();
    stopHub();
    w.cleanup();
  }
});
