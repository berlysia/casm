import assert from "node:assert/strict";
import { once } from "node:events";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { test } from "node:test";
import { webUpgrade } from "../src/project/web/upgrade.ts";
import { registerRuntime } from "../src/project/runtime.ts";
import { createEnrollToken } from "../src/project/web/credentials.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { append, readEvents } from "../src/project/store.ts";
import { until } from "./helpers.ts";
import { projectBox, settle } from "./project-helpers.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";

const config = { host: "hub.test", owner: "me", port: 0, httpsPort: 443, notify: { ntfy: null } };
const origin = "https://hub.test";
async function windowBox() {
  const box = projectBox();
  const sourceRoot = join(box.root, "src");
  cpSync(new URL("../src/", import.meta.url), sourceRoot, { recursive: true });
  const handler = await createWebHandler(box.dir, config, { sourceRoot, env: box.env });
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

async function enroll(w: Awaited<ReturnType<typeof windowBox>>) {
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
  return passkey;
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
    const passkey = await enroll(w);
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

test("a signed hub start waits for the detached runtime and cannot start it twice", async () => {
  const w = await windowBox();
  const path = "/api/system/hub/start";
  const runtime = join(w.dir, "runtime/hub.json");
  try {
    Object.assign(w.env, {
      INVOCATION_ID: "web-unit",
      XDG_STATE_HOME: join(w.root, "other-state"),
    });
    const key = await enroll(w);
    const options = await w.call(path + "-challenge", {}).json();
    assert.equal(options.status, 200);
    assert.equal((await w.call(path, {}).json()).status, 400);
    const second = await w.call(path + "-challenge", {}).json();
    const credential = key.assert(options.value.challenge);
    assert.equal((await w.call("/api/system/restart", { credential }).json()).status, 400);
    assert.equal((await w.call(path, { credential }).json()).status, 200);
    const { hub } = (await w.call("/api/system").json()).value;
    assert.equal(hub.running, true);
    assert.equal(hub.managed, false);
    assert.equal(
      (await w.call(path, { credential: key.assert(second.value.challenge) }).json()).status,
      409,
    );
    assert.equal((await w.call("/api/system").json()).value.hub.generation, hub.generation);
    assert.equal((await w.call("/api/p/demo/inbox").json()).value.hub.running, true);
    assert.equal((await w.call(path, { credential }).json()).status, 400);
    assert.equal((await w.call(path + "-challenge", {}).json()).status, 409);
  } finally {
    if (existsSync(runtime)) {
      process.kill(JSON.parse(readFileSync(runtime, "utf8")).pid, "SIGTERM");
      await until(() => !existsSync(runtime), 5000);
    }
    w.cleanup();
  }
});

test("a person renews only the signed failed project session and the ledger keeps their proof", async () => {
  const w = await windowBox();
  const path = "/api/p/demo/coordinator/renew";
  const old = "00000000-0000-4000-8000-000000000001";
  try {
    const key = await enroll(w);
    append(w.dir, "demo", { kind: "thread.created", origin: "hub", thread: "coord", casmId: old });
    const options = () => w.call(path + "-challenge", { casmId: old }).json();
    assert.equal((await options()).status, 409);
    append(w.dir, "demo", { kind: "coordinator.failed", origin: "hub", reason: "failure" });
    assert.equal((await w.call(path + "-challenge", { casmId: "other" }).json()).status, 409);
    const first = await options();
    const second = await options();
    assert.equal(first.status, 200);
    assert.equal((await w.call(path, {}).json()).status, 400);
    const credential = key.assert(first.value.challenge);
    assert.equal((await w.call(path.replace("demo", "other"), { credential }).json()).status, 400);
    assert.equal((await w.call("/api/system/hub/start", { credential }).json()).status, 400);
    w.setResult("ok");
    const result = await w.call(path, { credential }).json();
    assert.equal(result.status, 200);
    await settle(w.dir);
    assert.equal((await w.call(path, { credential }).json()).status, 400);
    assert.equal(
      (await w.call(path, { credential: key.assert(second.value.challenge) }).json()).status,
      409,
    );
    const renewals = readEvents(w.dir, "demo").filter((e) => e.kind === "coordinator.renewed");
    assert.equal(renewals.length, 1);
    const event = renewals[0]!;
    assert.equal(event.casmId, result.value.casmId);
    assert.notEqual(event.casmId, old);
    assert.equal(event.origin, "human");
    assert.equal(event.reason, "human");
    assert.equal(event.by, config.owner);
    assert.equal(event.assurance, "passkey");
    assert.equal(event.signature, credential.response.signature);
  } finally {
    w.cleanup();
  }
});

test("upgrade binds the fixed main revision, rejects replay and persists a failed build", async (t) => {
  const w = await windowBox();
  const managed = { INVOCATION_ID: "test", XPC_SERVICE_NAME: "test" };
  let stop = registerRuntime(w.dir, "web", managed);
  let stopHub = registerRuntime(w.dir, "hub", managed);
  try {
    const passkey = await enroll(w);
    const path = "/api/system/upgrade";
    const to = "b".repeat(40);
    // Only this handler's child processes see the stand-ins. No network or service manager.
    w.env.PATH = w.root + ":" + w.bin;
    writeFileSync(
      join(w.root, "git"),
      `#!/bin/sh
echo "$*" >> calls
case "$*" in
  "rev-parse HEAD") echo ${to} ;;
  "rev-parse --verify HEAD") echo ${"a".repeat(40)} ;;
  "rev-parse --verify refs/remotes/origin/main") echo ${to} ;;
  "rev-parse --abbrev-ref HEAD") echo main ;;
  "rev-list --count "*) echo 3 ;;
  "rev-parse --show-prefix"|"fetch "*|"status --porcelain"|"merge-base "*|"merge --ff-only ${to}") ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
    writeFileSync(join(w.root, "pnpm"), '#!/bin/sh\necho "$*" >> calls\n[ "$1" = install ]\n', {
      mode: 0o700,
    });
    const post = (body: unknown) => w.call(path, body).json();
    const challenge = (body: unknown) => w.call(path + "-challenge", body).json();
    const check = await w.call(path + "-check", {}).json();
    assert.equal(check.value.behind, 3);
    assert.equal((await challenge({ to, ref: "other" })).status, 400);
    assert.equal((await challenge({ to: "other" })).status, 409);
    const { value } = await challenge({ to });
    const { opId } = value;
    assert.equal((await post({ opId })).status, 400);
    const credential = passkey.assert(value.challenge);
    assert.equal((await post({ opId: "other", credential })).status, 400);
    assert.equal((await post({ opId, credential, command: "other" })).status, 400);
    assert.equal((await post({ opId, credential })).status, 200);
    assert.equal((await post({ opId, credential })).status, 400);
    const file = join(w.dir, "runtime", "upgrade.json");
    await until(() => JSON.parse(readFileSync(file, "utf8")).state === "failed", 5000);
    assert.deepEqual((await w.call(path).json()).value.job, {
      opId,
      to,
      state: "failed",
      phase: "build",
    });
    const calls = readFileSync(join(w.root, "calls"), "utf8");
    assert.match(calls, /fetch .* origin refs\/heads\/main:refs\/remotes\/origin\/main/);
    assert.ok(
      calls.includes("merge --ff-only " + to + "\ninstall --frozen-lockfile\nrun build:web"),
    );
    // Retry with successful tools, and simulate the service manager's new generation.
    writeFileSync(join(w.root, "pnpm"), "#!/bin/sh\nexit 0\n");
    const signal = t.mock.method(process, "kill", () => true);
    const hubFile = join(w.dir, "runtime", "hub.json");
    const original = JSON.parse(readFileSync(hubFile, "utf8"));
    writeFileSync(hubFile, JSON.stringify({ ...original, bootCodeHash: "old" }));
    const next = (await challenge({ to })).value;
    assert.equal(
      (await post({ opId: next.opId, credential: passkey.assert(next.challenge) })).status,
      200,
    );
    assert.equal((await challenge({ to })).status, 409);
    await until(() => signal.mock.callCount() === 1, 5000);
    assert.equal((await w.call(path).json()).value.job.state, "pending");
    assert.equal((await w.call(path).json()).value.job.phase, "hub");
    assert.equal(stopHub(), true);
    const gap = (await w.call("/api/system").json()).value;
    assert.equal(gap.hub.running, false);
    assert.equal(gap.hub.restarting, true);
    assert.equal(gap.upgrading, true);
    assert.equal(signal.mock.callCount(), 1);
    stopHub = registerRuntime(w.dir, "hub", managed);
    await until(() => signal.mock.callCount() === 2, 5000);
    const recovered = (await w.call("/api/system").json()).value;
    assert.notEqual(recovered.hub.generation, original.generation);
    assert.equal(recovered.hub.restarting, false);
    assert.equal(recovered.hub.updateAvailable, false);
    assert.equal(recovered.web.restarting, true);
    assert.equal((await w.call(path).json()).value.job.phase, "web");
    stop();
    stop = registerRuntime(w.dir, "web", managed);
    const replacement = webUpgrade(w.dir, () => to, w.sourceRoot, w.env);
    assert.deepEqual(replacement.status(), { opId: next.opId, to, state: "done", phase: "web" });
    assert.equal((await w.call(path).json()).value.job.state, "done");
  } finally {
    stopHub();
    stop();
    w.cleanup();
  }
});
