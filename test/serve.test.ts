import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { registerSession } from "../src/mailbox.ts";
import { start } from "../src/run.ts";
import { loadServePolicy, pollServeOnce } from "../src/serve.ts";
import type { ServeRequest, ServeResponse } from "../src/serve.ts";
import { startFakeTorifune } from "./fake-torifune.ts";
import { initGitRepo, sandbox } from "./helpers.ts";
import { needs } from "./requirements.ts";

const needsUnix = await needs("unix-listen");

function makeReq(overrides: Partial<ServeRequest> = {}): ServeRequest {
  return {
    protocol: 1,
    requestId: "req-1",
    op: "list",
    deadline: Date.now() + 30_000,
    from: "claude:caller",
    depth: 0,
    ...overrides,
  };
}

async function sendToServe(
  daemon: Awaited<ReturnType<typeof startFakeTorifune>>,
  serveSessionId: string,
  fromDeviceId: string,
  req: ServeRequest,
  dir: string,
  env: NodeJS.ProcessEnv,
  state = { activeSpawns: 0 },
): Promise<ServeResponse> {
  const beforeLen = daemon.sentMessages.length;
  daemon.pushInbox(serveSessionId, {
    message: { deviceId: fromDeviceId, messageId: req.requestId },
    from: {
      deviceId: fromDeviceId,
      sessionId: "remote-caller",
      harness: { kind: "casm", installationId: "casm", nativeSessionId: "casm" },
    },
    to: { deviceId: daemon.deviceId, sessionId: serveSessionId },
    contentType: "text/plain",
    body: JSON.stringify(req),
    replyTo: null,
    createdAt: new Date().toISOString(),
    delivery: {
      localSavedAt: new Date().toISOString(),
      deviceSavedAt: new Date().toISOString(),
      adapterAcceptedAt: null,
      acknowledgedAt: null,
    },
  });
  await pollServeOnce(serveSessionId, dir, env, state);
  const reply = daemon.sentMessages[beforeLen] as { kind: string; body: string };
  assert.equal(reply.kind, "reply");
  return JSON.parse(reply.body) as ServeResponse;
}

test(
  "serve denies all without serve.json, rejects unsafe serve.json, enforces policy/limits/deadline/depth, and deduplicates requestId",
  { ...needsUnix, timeout: 8000 },
  async (t) => {
    const box = sandbox();
    t.after(() => box.cleanup());
    const daemon = await startFakeTorifune(box.env.TORIFUNE_DEVICE_HOME!);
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
    // Ensure state dir exists
    const repo = join(box.root, "allowed-repo");
    const outside = join(box.root, "outside");
    mkdirSync(repo, { recursive: true });
    mkdirSync(outside, { recursive: true });
    initGitRepo(repo, box.env);

    // 1. Missing serve.json denies all
    const rMissing = await sendToServe(
      daemon,
      serveSess.id,
      "dev-allowed",
      makeReq({ requestId: "r-missing" }),
      box.dir,
      box.env,
    );
    assert.equal(rMissing.ok, false);
    assert.match(rMissing.error!, /serve\.json is missing/);

    // 2. Bad permissions (0644) / symlink fails closed
    const policyPath = join(box.dir, "serve.json");
    writeFileSync(policyPath, "{}", { mode: 0o600 });
    chmodSync(policyPath, 0o644);
    assert.throws(() => loadServePolicy(box.dir), { exitCode: 3 });
    rmSync(policyPath);
    const target = join(box.root, "p.json");
    writeFileSync(target, "{}", { mode: 0o600 });
    symlinkSync(target, policyPath);
    assert.throws(() => loadServePolicy(box.dir), { exitCode: 3 });
    rmSync(policyPath);

    // 3. Valid policy
    writeFileSync(
      policyPath,
      JSON.stringify({
        allowedDevices: ["dev-allowed"],
        allowedOps: ["spawn", "resume", "status", "wait", "list", "send"],
        allowedAgents: ["codex", "claude"],
        allowedCwdRoots: [repo],
        allowWrite: false,
        maxConcurrent: 1,
        maxPerDay: 2,
      }),
      { mode: 0o600 },
    );

    // Disallowed device
    const rDev = await sendToServe(
      daemon,
      serveSess.id,
      "dev-evil",
      makeReq({ requestId: "r-dev" }),
      box.dir,
      box.env,
    );
    assert.equal(rDev.ok, false);
    assert.match(rDev.error!, /allowedDevices/);

    // Expired deadline
    const rExp = await sendToServe(
      daemon,
      serveSess.id,
      "dev-allowed",
      makeReq({ requestId: "r-exp", deadline: Date.now() - 1000 }),
      box.dir,
      box.env,
    );
    assert.equal(rExp.ok, false);
    assert.match(rExp.error!, /deadline/);

    // Invalid / over-limit depth
    for (const badDepth of [-1, 2, 1.5]) {
      const rDep = await sendToServe(
        daemon,
        serveSess.id,
        "dev-allowed",
        makeReq({ requestId: `r-dep-${badDepth}`, depth: badDepth }),
        box.dir,
        box.env,
      );
      assert.equal(rDep.ok, false);
      assert.match(rDep.error!, /depth/);
    }

    // Disallowed agent, disallowed cwd, write=true when allowWrite=false
    const rAgent = await sendToServe(
      daemon,
      serveSess.id,
      "dev-allowed",
      makeReq({
        requestId: "r-agent",
        op: "spawn",
        agent: "grok",
        prompt: "hi",
        cwd: repo,
        write: false,
      }),
      box.dir,
      box.env,
    );
    assert.equal(rAgent.ok, false);
    assert.match(rAgent.error!, /Agent not allowed/);

    const rCwd = await sendToServe(
      daemon,
      serveSess.id,
      "dev-allowed",
      makeReq({
        requestId: "r-cwd",
        op: "spawn",
        agent: "codex",
        prompt: "hi",
        cwd: outside,
        write: false,
      }),
      box.dir,
      box.env,
    );
    assert.equal(rCwd.ok, false);
    assert.match(rCwd.error!, /allowedCwdRoots/);

    const rWrite = await sendToServe(
      daemon,
      serveSess.id,
      "dev-allowed",
      makeReq({
        requestId: "r-write",
        op: "spawn",
        agent: "codex",
        prompt: "hi",
        cwd: repo,
        write: true,
      }),
      box.dir,
      box.env,
    );
    assert.equal(rWrite.ok, false);
    assert.match(rWrite.error!, /write mode is not allowed/);

    // Missing targetHandle
    const rTarget = await sendToServe(
      daemon,
      serveSess.id,
      "dev-allowed",
      makeReq({ requestId: "r-target", op: "status", targetHandle: "codex:nonexistent" }),
      box.dir,
      box.env,
    );
    assert.equal(rTarget.ok, false);
    assert.match(rTarget.error!, /Session not found/);

    // maxConcurrent exceeded
    const rConc = await sendToServe(
      daemon,
      serveSess.id,
      "dev-allowed",
      makeReq({
        requestId: "r-conc",
        op: "spawn",
        agent: "codex",
        prompt: "hi",
        cwd: repo,
        write: false,
      }),
      box.dir,
      box.env,
      { activeSpawns: 1 },
    );
    assert.equal(rConc.ok, false);
    assert.match(rConc.error!, /maxConcurrent/);

    // Allowed spawn succeeds and requestId replay executes only ONCE
    const rOk = await sendToServe(
      daemon,
      serveSess.id,
      "dev-allowed",
      makeReq({
        requestId: "r-spawn-1",
        op: "spawn",
        agent: "codex",
        prompt: "allowed task",
        cwd: repo,
        write: false,
      }),
      box.dir,
      box.env,
    );
    assert.equal(rOk.ok, true);
    assert.equal((rOk.result as { result: string }).result, "allowed task");
    assert.equal(box.logs().length, 1);

    const rReplay = await sendToServe(
      daemon,
      serveSess.id,
      "dev-allowed",
      makeReq({
        requestId: "r-spawn-1",
        op: "spawn",
        agent: "codex",
        prompt: "allowed task",
        cwd: repo,
        write: false,
      }),
      box.dir,
      box.env,
    );
    assert.deepEqual(rReplay, rOk);
    assert.equal(box.logs().length, 1);

    // Second allowed spawn succeeds (maxPerDay = 2), third exceeds maxPerDay
    const localRec = await start(
      { agent: "claude", prompt: "local", write: false },
      box.env,
      box.dir,
    );
    const rOk2 = await sendToServe(
      daemon,
      serveSess.id,
      "dev-allowed",
      makeReq({
        requestId: "r-resume-2",
        op: "resume",
        targetHandle: localRec.aliases[0]!,
        prompt: "turn 2",
      }),
      box.dir,
      box.env,
    );
    assert.equal(rOk2.ok, true);
    const rDayCap = await sendToServe(
      daemon,
      serveSess.id,
      "dev-allowed",
      makeReq({
        requestId: "r-spawn-3",
        op: "spawn",
        agent: "codex",
        prompt: "over cap",
        cwd: repo,
        write: false,
      }),
      box.dir,
      box.env,
    );
    assert.equal(rDayCap.ok, false);
    assert.match(rDayCap.error!, /maxPerDay/);
  },
);

test(
  "serve strips ANTIGRAVITY_CONVERSATION_ID on anonymous req.from=unknown send",
  { ...needsUnix, timeout: 8000 },
  async (t) => {
    const box = sandbox({ ANTIGRAVITY_CONVERSATION_ID: "c1" });
    t.after(() => box.cleanup());
    const daemon = await startFakeTorifune(box.env.TORIFUNE_DEVICE_HOME!);
    t.after(() => daemon.close());

    const { whoami } = await import("../src/envelope.ts");
    assert.equal(whoami(box.env), "agy:c1");

    const serveSess = await registerSession(
      {
        kind: "casm-serve",
        version: "1",
        installationId: "casm-serve",
        nativeSessionId: "casm-serve",
        instanceId: "s-anon",
        displayName: "casm serve",
        state: "running",
      },
      box.env,
    );
    const repo = join(box.root, "repo");
    mkdirSync(repo, { recursive: true });
    initGitRepo(repo, box.env);
    mkdirSync(box.dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(box.dir, "serve.json"),
      JSON.stringify({
        allowedDevices: ["dev-allowed"],
        allowedOps: ["send"],
        allowedAgents: ["codex"],
        allowedCwdRoots: [repo],
        allowWrite: false,
      }),
      { mode: 0o600 },
    );

    const localRec = await start(
      { agent: "codex", prompt: "seed", write: false, cwd: repo },
      box.env,
      box.dir,
    );
    const rAnon = await sendToServe(
      daemon,
      serveSess.id,
      "dev-allowed",
      makeReq({
        requestId: "r-anon-agy",
        op: "send",
        targetHandle: `codex:${localRec.nativeId!}`,
        message: "ping",
        from: "unknown",
      }),
      box.dir,
      box.env,
    );
    assert.equal(rAnon.ok, true);
    assert.equal(rAnon.exitCode, 0);
    const queueLog = box.logs().at(-1)!;
    assert.equal(queueLog.args[0], "queue");
    assert.match(queueLog.args.at(-1)!, /^\[casm\] from=unknown（/);
  },
);
