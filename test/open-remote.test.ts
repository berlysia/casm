import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { registerSession } from "../src/mailbox.ts";
import type { OpenResult } from "../src/open.ts";
import { pollServeOnce } from "../src/serve.ts";
import { ensureState } from "../src/state.ts";
import { startFakeTorifune } from "./fake-torifune.ts";
import { codexBox } from "./fake-appserver.ts";
import { cli, sandbox } from "./helpers.ts";
import { needs } from "./requirements.ts";

const needsUnix = await needs("unix-listen");

// The peer's serve runs in this process: every RPC the CLI sends is pushed into the serve inbox
// and polled once, so the whole request/response path is real except openSession.
async function fixture(t: TestContext, options: { deliver?: boolean; realOpen?: boolean } = {}) {
  const box = sandbox({ CASM_REMOTE_POLL_MS: "5" });
  t.after(() => box.cleanup());
  const requests: Record<string, unknown>[] = [];
  let serveId = "";
  const daemon: Awaited<ReturnType<typeof startFakeTorifune>> = await startFakeTorifune(
    box.env.TORIFUNE_DEVICE_HOME!,
    {
      remoteSessions: [
        {
          sessionId: "serve-1",
          deviceId: "devB",
          harness: { kind: "casm-serve", version: "1" },
          displayName: "casm serve",
          state: "running",
          lastObservedAt: new Date().toISOString(),
          projectRef: null,
          parentSessionId: null,
          stale: false,
        },
      ],
      onRemoteMessage: (msg) => {
        requests.push(JSON.parse(msg.body) as Record<string, unknown>);
        if (options.deliver === false) return;
        daemon.pushInbox(serveId, {
          message: { deviceId: "devB", messageId: msg.messageId },
          from: {
            deviceId: "devB",
            sessionId: msg.fromSessionId,
            harness: { kind: "casm", installationId: "casm", nativeSessionId: "casm" },
          },
          to: { deviceId: "devB", sessionId: serveId },
          contentType: "text/plain",
          body: msg.body,
          replyTo: null,
          createdAt: new Date().toISOString(),
          delivery: {
            localSavedAt: new Date().toISOString(),
            deviceSavedAt: new Date().toISOString(),
            adapterAcceptedAt: null,
            acknowledgedAt: null,
          },
        });
        const openSession = async (): Promise<OpenResult> => ({
          output: {
            schemaVersion: 1,
            kind: "open",
            casmId: "id",
            handle: "codex:id",
            displayName: "codex:id",
            agent: "codex",
            nativeId: "id",
            cwd: box.root,
            host: { type: "codex-daemon", socket: "x" },
            createdAt: 0,
            status: "live",
          },
          exitCode: 0,
          notice: null,
        });
        // realOpen runs the real openSession, which reaches a fake codex daemon through CODEX_HOME.
        void pollServeOnce(
          serveId,
          box.dir,
          box.env,
          { activeSpawns: 0 },
          options.realOpen === true ? {} : { openSession },
        );
      },
    },
  );
  t.after(() => daemon.close());
  serveId = (
    await registerSession(
      {
        kind: "casm-serve",
        version: "1",
        installationId: "casm-serve",
        nativeSessionId: "casm-serve",
        instanceId: "s1",
        displayName: "casm serve",
        state: "running",
      },
      box.env,
    )
  ).id;
  ensureState(box.dir);
  writeFileSync(
    join(box.dir, "serve.json"),
    JSON.stringify({
      allowedDevices: [],
      allowedOps: [],
      allowedAgents: [],
      allowedCwdRoots: [],
      allowWrite: false,
      allowOpen: { devices: ["devB"], agents: ["codex"], cwdRoots: [box.root] },
    }),
    { mode: 0o600 },
  );
  return { box, requests, base: ["open", "codex", "--device", "devB"] };
}

test(
  "open codex --device devB --cwd /remote/dir -- hi: the request carries op open, agent, unresolved cwd, prompt, depth 0",
  needsUnix,
  async (t) => {
    const f = await fixture(t);
    await cli(f.box.env, [...f.base, "--cwd", "/remote/dir", "--", "hi"]);
    assert.deepEqual(
      {
        op: f.requests[0]?.op,
        agent: f.requests[0]?.agent,
        cwd: f.requests[0]?.cwd,
        prompt: f.requests[0]?.prompt,
        depth: f.requests[0]?.depth,
      },
      { op: "open", agent: "codex", cwd: "/remote/dir", prompt: "hi", depth: 0 },
    );
  },
);

test(
  "peer returns handle codex:id -> output handle devB/codex:id, exit 0",
  needsUnix,
  async (t) => {
    const f = await fixture(t);
    const result = await cli(f.box.env, [...f.base, "--cwd", f.box.root, "--", "hi"]);
    assert.equal(result.code, 0);
    const output = JSON.parse(result.stdout) as { handle: string; displayName: string };
    assert.equal(output.handle, "devB/codex:id");
    assert.equal(output.displayName, "devB/codex:id");
  },
);

test("no --cwd -> 2, no request is sent", needsUnix, async (t) => {
  const f = await fixture(t);
  const result = await cli(f.box.env, [...f.base, "--", "hi"]);
  assert.equal(result.code, 2);
  assert.equal(f.requests.length, 0);
});

test("no reply (--reply-timeout 0.05) -> 8, output has requestId", needsUnix, async (t) => {
  const f = await fixture(t, { deliver: false });
  const result = await cli(f.box.env, [
    ...f.base,
    "--cwd",
    f.box.root,
    "--reply-timeout",
    "0.05",
    "--",
    "hi",
  ]);
  assert.equal(result.code, 8);
  const output = JSON.parse(result.stdout) as { requestId?: string; state?: string };
  assert.ok(output.requestId);
  assert.equal(output.state, "unknown");
});

test("peer returns 5 -> exit 5 and the error text on stderr", needsUnix, async (t) => {
  const f = await fixture(t);
  const result = await cli(f.box.env, [...f.base, "--cwd", "/remote/dir", "--", "hi"]);
  assert.equal(result.code, 5);
  assert.match(result.stderr, /cwd not in allowOpen\.cwdRoots: \/remote\/dir/);
});

test("CASM_DEPTH=1 -> 6, no request is sent", needsUnix, async (t) => {
  const f = await fixture(t);
  const result = await cli({ ...f.box.env, CASM_DEPTH: "1" }, [
    ...f.base,
    "--cwd",
    f.box.root,
    "--",
    "hi",
  ]);
  assert.equal(result.code, 6);
  assert.equal(f.requests.length, 0);
});

test(
  "stdin prompt via -- -: the daemon's turn/start text has exactly one [casm] from= line, then the body",
  needsUnix,
  async (t) => {
    const f = await fixture(t, { realOpen: true });
    const x = await codexBox();
    t.after(() => x.done());
    Object.assign(f.box.env, {
      CODEX_HOME: x.box.env.CODEX_HOME,
      CASM_CODEX_RPC_TIMEOUT_MS: x.box.env.CASM_CODEX_RPC_TIMEOUT_MS,
    });
    const result = await cli(
      f.box.env,
      [...f.base, "--cwd", f.box.root, "--", "-"],
      "line1\nline2",
    );
    assert.equal(result.code, 0, result.stderr);
    const turn = x.daemon.received.find((item) => item.method === "turn/start")?.params as {
      input: { text: string }[];
    };
    const text = turn.input[0]!.text;
    assert.equal(text.split("\n").filter((line) => line.startsWith("[casm] from=")).length, 1);
    assert.ok(text.startsWith("[casm] from="));
    assert.ok(text.endsWith("\nline1\nline2"), JSON.stringify(text));
  },
);
