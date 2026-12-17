import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { registerSession } from "../src/mailbox.ts";
import { peers } from "../src/peers.ts";
import { buildRequestId, findLiveRemoteServe, remoteRpc } from "../src/remote.ts";
import { send } from "../src/send.ts";
import { pollServeOnce } from "../src/serve.ts";
import type { ServeRequest } from "../src/serve.ts";
import { startFakeTorifune } from "./fake-torifune.ts";
import { ensureState } from "../src/state.ts";
import { cli, initGitRepo, sandbox } from "./helpers.ts";
import { needs } from "./requirements.ts";

const needsUnix = await needs("unix-listen");

test(
  "peers lists tf: handles and remote casm handles from live serve, ignoring stale serve",
  { ...needsUnix, timeout: 8000 },
  async (t) => {
    const box = sandbox();
    t.after(() => box.cleanup());
    const repo = join(box.root, "repo");
    mkdirSync(repo, { recursive: true });
    initGitRepo(repo, box.env);

    let daemon: Awaited<ReturnType<typeof startFakeTorifune>>;
    let serveSessId = "";
    daemon = await startFakeTorifune(box.env.TORIFUNE_DEVICE_HOME!, {
      peers: [{ deviceId: "dev-peer", fingerprint: "fp", certificate: { label: "macbook" } }],
      remoteDevices: [
        {
          deviceId: "dev-peer",
          label: "macbook",
          revision: 1,
          generatedAt: Date.now(),
          receivedAt: Date.now(),
          stale: false,
          truncated: false,
        },
        {
          deviceId: "dev-stale",
          label: "old-box",
          revision: 1,
          generatedAt: Date.now(),
          receivedAt: Date.now(),
          stale: false,
          truncated: false,
        },
      ],
      remoteSessions: [
        {
          sessionId: "tf-1",
          deviceId: "dev-peer",
          harness: { kind: "claude", version: "2.1.332" },
          displayName: "main",
          state: "running",
          lastObservedAt: new Date().toISOString(),
          projectRef: null,
          parentSessionId: null,
          stale: false,
        },
        {
          sessionId: "serve-1",
          deviceId: "dev-peer",
          harness: { kind: "casm-serve", version: "1" },
          displayName: "casm serve",
          state: "running",
          lastObservedAt: new Date().toISOString(),
          projectRef: null,
          parentSessionId: null,
          stale: false,
        },
        {
          sessionId: "serve-stale",
          deviceId: "dev-stale",
          harness: { kind: "casm-serve", version: "1" },
          displayName: "stale serve",
          state: "running",
          lastObservedAt: new Date(Date.now() - 200_000).toISOString(),
          projectRef: null,
          parentSessionId: null,
          stale: false,
        },
      ],
      onRemoteMessage: (msg) => {
        daemon.pushInbox(serveSessId, {
          message: { deviceId: "dev-peer", messageId: msg.messageId },
          from: {
            deviceId: "dev-peer",
            sessionId: msg.fromSessionId,
            harness: { kind: "casm", installationId: "casm", nativeSessionId: "casm" },
          },
          to: { deviceId: "dev-peer", sessionId: serveSessId },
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
        void pollServeOnce(serveSessId, box.dir, box.env, { activeSpawns: 0 });
      },
    });
    t.after(() => daemon.close());

    const serveSess = await registerSession(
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
    );
    serveSessId = serveSess.id;
    ensureState(box.dir);
    writeFileSync(
      join(box.dir, "serve.json"),
      JSON.stringify({
        allowedDevices: ["dev-peer"],
        allowedOps: ["spawn", "resume", "status", "wait", "list", "send"],
        allowedAgents: ["claude", "codex"],
        allowedCwdRoots: [repo],
        allowWrite: false,
        maxConcurrent: 2,
        maxPerDay: 20,
      }),
      { mode: 0o600 },
    );

    // Stale serve is not live
    assert.equal(await findLiveRemoteServe("dev-stale", box.env), null);
    assert.notEqual(await findLiveRemoteServe("dev-peer", box.env), null);

    // Remote send to stale serve fails with exitCode 7
    await assert.rejects(send({ target: "dev-stale/codex:abc", message: "hi" }, box.env, box.dir), {
      exitCode: 7,
    });

    // Remote spawn -> peers -> resume -> status -> wait -> send
    const spawned = await cli(box.env, [
      "spawn",
      "codex",
      "--device",
      "dev-peer",
      "--read-only",
      "--cwd",
      repo,
      "--",
      "remote work",
    ]);
    assert.equal(spawned.code, 0, spawned.stderr);
    const spawnedJson = JSON.parse(spawned.stdout) as { handle: string; result: string };
    assert.equal(spawnedJson.handle, "dev-peer/codex:native-test");
    assert.equal(spawnedJson.result, "remote work");

    const peerList = await peers(box.env);
    const devPeer = peerList.find((p) => p.deviceId === "dev-peer")!;
    assert.equal(devPeer.label, "macbook");
    assert(devPeer.tfSessions.some((s) => s.handle === "dev-peer/tf:tf-1"));
    assert(devPeer.casmHandles.includes("dev-peer/codex:native-test"));

    const resumed = await cli(box.env, ["resume", "dev-peer/codex:native-test", "--", "turn 2"]);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal((JSON.parse(resumed.stdout) as { result: string }).result, "turn 2");

    const st = await cli(box.env, ["status", "dev-peer/codex:native-test"]);
    assert.equal(st.code, 0, st.stderr);
    const wt = await cli(box.env, ["wait", "dev-peer/codex:native-test"]);
    assert.equal(wt.code, 0, wt.stderr);

    const sent = await send(
      { target: "dev-peer/codex:native-test", message: "ping" },
      box.env,
      box.dir,
    );
    assert.equal(sent.exitCode, 0);
    assert.equal(sent.output.state, "accepted");
  },
);

test(
  "remoteRpc returns timedOut on missing reply without retry, and --request-id retry is idempotent",
  { ...needsUnix, timeout: 8000 },
  async (t) => {
    const box = sandbox({ CASM_REMOTE_POLL_MS: "10" });
    t.after(() => box.cleanup());
    const repo = join(box.root, "repo");
    mkdirSync(repo, { recursive: true });
    initGitRepo(repo, box.env);

    let deliverToServe = false;
    let daemon: Awaited<ReturnType<typeof startFakeTorifune>>;
    let serveSessId = "";
    daemon = await startFakeTorifune(box.env.TORIFUNE_DEVICE_HOME!, {
      remoteSessions: [
        {
          sessionId: "serve-1",
          deviceId: "dev-peer",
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
        if (!deliverToServe) return;
        daemon.pushInbox(serveSessId, {
          message: { deviceId: "dev-peer", messageId: msg.messageId },
          from: {
            deviceId: "dev-peer",
            sessionId: msg.fromSessionId,
            harness: { kind: "casm", installationId: "casm", nativeSessionId: "casm" },
          },
          to: { deviceId: "dev-peer", sessionId: serveSessId },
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
        void pollServeOnce(serveSessId, box.dir, box.env, { activeSpawns: 0 });
      },
    });
    t.after(() => daemon.close());

    const serveSess = await registerSession(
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
    );
    serveSessId = serveSess.id;
    ensureState(box.dir);
    writeFileSync(
      join(box.dir, "serve.json"),
      JSON.stringify({
        allowedDevices: ["dev-peer"],
        allowedOps: ["spawn"],
        allowedAgents: ["codex"],
        allowedCwdRoots: [repo],
        allowWrite: false,
        maxConcurrent: 2,
        maxPerDay: 20,
      }),
      { mode: 0o600 },
    );

    // Reply timeout via CLI -> exitCode 8, status unknown
    const timed = await cli(box.env, [
      "spawn",
      "codex",
      "--device",
      "dev-peer",
      "--read-only",
      "--cwd",
      repo,
      "--reply-timeout",
      "0.05",
      "--request-id",
      "req-fixed-1",
      "--",
      "slow task",
    ]);
    assert.equal(timed.code, 8);
    assert.equal((JSON.parse(timed.stdout) as { status: string }).status, "unknown");

    // Manual retry with same --request-id executes once when serve responds
    deliverToServe = true;
    const req: ServeRequest = {
      protocol: 1,
      requestId: buildRequestId("req-fixed-1"),
      op: "spawn",
      agent: "codex",
      prompt: "slow task",
      cwd: repo,
      write: false,
      deadline: Date.now() + 30_000,
      from: "unknown",
      depth: 0,
    };
    const r1 = await remoteRpc("dev-peer", req, 2, box.env);
    const r2 = await remoteRpc("dev-peer", req, 2, box.env);
    assert.equal(r1.timedOut, false);
    assert.equal(r2.timedOut, false);
    assert.equal(box.logs().length, 1);
  },
);
