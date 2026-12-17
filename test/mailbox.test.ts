import assert from "node:assert/strict";
import { test } from "node:test";
import { registerSession } from "../src/mailbox.ts";
import { send } from "../src/send.ts";
import { startFakeTorifune } from "./fake-torifune.ts";
import { sandbox } from "./helpers.ts";
import { needs } from "./requirements.ts";

const needsUnix = await needs("unix-listen");

test(
  "mailbox rejects protocol mismatch, 0/multiple root sessions, and delivers to single root",
  { ...needsUnix, timeout: 5000 },
  async (t) => {
    const box = sandbox();
    t.after(() => box.cleanup());

    const badDaemon = await startFakeTorifune(box.env.TORIFUNE_DEVICE_HOME!, {
      protocolVersion: 2,
    });
    await assert.rejects(
      send({ target: "claude:c1", message: "hi", via: "mailbox" }, box.env, box.dir),
      /protocol version mismatch/,
    );
    await badDaemon.close();

    const daemon = await startFakeTorifune(box.env.TORIFUNE_DEVICE_HOME!);
    t.after(() => daemon.close());

    // 0 root sessions
    await assert.rejects(
      send({ target: "claude:c1", message: "hi", via: "mailbox" }, box.env, box.dir),
      /no torifune root session found/,
    );

    // Register 1 root session -> succeeds and creates casm-sender once
    const target = await registerSession(
      {
        kind: "claude",
        version: "2.1.322",
        installationId: "inst-1",
        nativeSessionId: "c1",
        instanceId: "i1",
        displayName: "claude c1",
        state: "running",
      },
      box.env,
    );
    const res = await send({ target: "claude:c1", message: "hello mailbox" }, box.env, box.dir);
    assert.equal(res.exitCode, 0);
    assert.equal(res.output.route, "mailbox");
    assert.equal(res.output.state, "stored");
    assert.equal(daemon.sessions.filter((s) => s.harness.kind === "casm").length, 1);

    // Sending again reuses existing casm-sender
    const res2 = await send({ target: "claude:c1", message: "second" }, box.env, box.dir);
    assert.equal(res2.exitCode, 0);
    assert.equal(daemon.sessions.filter((s) => s.harness.kind === "casm").length, 1);
    assert.equal(target.id, (daemon.sentMessages[0] as { toSessionId: string }).toSessionId);

    // Multiple root sessions -> ambiguous, rejected
    await registerSession(
      {
        kind: "claude",
        version: "2.1.322",
        installationId: "inst-2",
        nativeSessionId: "c1",
        instanceId: "i2",
        displayName: "claude c1 dup",
        state: "running",
      },
      box.env,
    );
    await assert.rejects(
      send({ target: "claude:c1", message: "ambiguous" }, box.env, box.dir),
      /multiple torifune root sessions/,
    );
  },
);

test(
  "remote tf: handle reports relayed before deviceSavedAt and stored after confirmation",
  { ...needsUnix, timeout: 5000 },
  async (t) => {
    const box = sandbox();
    t.after(() => box.cleanup());
    const daemonUnconfirmed = await startFakeTorifune(box.env.TORIFUNE_DEVICE_HOME!, {
      remoteConfirmed: false,
    });
    const relayed = await send(
      { target: "dev2/tf:sess-99", message: "hi remote" },
      box.env,
      box.dir,
    );
    assert.equal(relayed.exitCode, 0);
    assert.equal(relayed.output.route, "mailbox");
    assert.equal(relayed.output.state, "relayed");
    const payload = daemonUnconfirmed.sentMessages[0] as {
      toDeviceId?: string;
      toSessionId?: string;
    };
    assert.equal(payload.toDeviceId, "dev2");
    assert.equal(payload.toSessionId, "sess-99");
    await daemonUnconfirmed.close();

    const daemonConfirmed = await startFakeTorifune(box.env.TORIFUNE_DEVICE_HOME!, {
      remoteConfirmed: true,
    });
    t.after(() => daemonConfirmed.close());
    const stored = await send(
      { target: "dev2/tf:sess-99", message: "hi confirmed" },
      box.env,
      box.dir,
    );
    assert.equal(stored.exitCode, 0);
    assert.equal(stored.output.state, "stored");
  },
);
