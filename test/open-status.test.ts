import assert from "node:assert/strict";
import { test } from "node:test";
import { saveOpenRecord } from "../src/open-state.ts";
import type { OpenOutput } from "../src/open-state.ts";
import { registerSession } from "../src/mailbox.ts";
import { send } from "../src/send.ts";
import { startFakeTorifune } from "./fake-torifune.ts";
import { cli } from "./helpers.ts";
import { SESSION, openBox, record } from "./open-helpers.ts";
import { needs } from "./requirements.ts";

const needsUnix = await needs("unix-listen");

test("T3: claude status is live, gone or unknown", async () => {
  const { box, setAgents, agentCalls } = openBox();
  try {
    saveOpenRecord(box.dir, record(), true);
    const statusOf = async (env: NodeJS.ProcessEnv = box.env) =>
      (JSON.parse((await cli(env, ["status", `claude:${SESSION}`])).stdout) as OpenOutput).status;
    setAgents([{ id: "abcd1234", sessionId: SESSION }]);
    assert.equal(await statusOf(), "live");
    setAgents([{ id: "zzzzzzzz", sessionId: "other" }]);
    assert.equal(await statusOf(), "gone");
    assert.equal(await statusOf({ ...box.env, FAKE_AGENTS_MODE: "exit1" }), "unknown");
    assert.equal(
      await statusOf({
        ...box.env,
        FAKE_AGENTS_MODE: "hang",
        CASM_OPEN_STATUS_TIMEOUT_MS: "150",
      }),
      "unknown",
    );
    // ls shares one call across all open rows.
    const before = agentCalls().length;
    saveOpenRecord(
      box.dir,
      record({
        casmId: "22222222-2222-4333-8444-555555555555",
        nativeId: "s2",
        aliases: ["claude:s2"],
      }),
      true,
    );
    await cli(box.env, ["ls"]);
    assert.equal(agentCalls().length, before + 1);
  } finally {
    box.cleanup();
  }
});
test("T3: status of an open handle matches the ls row and exits 0", async () => {
  const { box, setAgents } = openBox();
  try {
    saveOpenRecord(box.dir, record(), true);
    setAgents([{ id: "abcd1234", sessionId: SESSION }]);
    const status = await cli(box.env, ["status", `claude:${SESSION}`]);
    assert.equal(status.code, 0, status.stderr);
    const listed = JSON.parse((await cli(box.env, ["ls", "--json"])).stdout) as unknown[];
    assert.deepEqual(JSON.parse(status.stdout), listed[0]);
  } finally {
    box.cleanup();
  }
});
test("T3: wait, resume and cancel refuse open handles with 2", async () => {
  const { box } = openBox();
  try {
    saveOpenRecord(box.dir, record(), true);
    const handle = `claude:${SESSION}`;
    for (const args of [
      ["wait", handle],
      ["resume", handle, "--", "hi"],
      ["cancel", handle],
    ]) {
      const result = await cli(box.env, args);
      assert.equal(result.code, 2, args[0]);
      assert.match(result.stderr, /open sessions are not supported by wait\/resume\/cancel/);
    }
  } finally {
    box.cleanup();
  }
});
test(
  "T3: send to an open claude refuses live (7) and routes through the mailbox",
  needsUnix,
  async (t) => {
    const { box } = openBox();
    t.after(() => box.cleanup());
    saveOpenRecord(box.dir, record(), true);
    const handle = `claude:${SESSION}`;
    assert.equal((await cli(box.env, ["send", handle, "--via", "live", "--", "hi"])).code, 7);
    const daemon = await startFakeTorifune(box.env.TORIFUNE_DEVICE_HOME!);
    t.after(() => daemon.close());
    await registerSession(
      {
        kind: "claude",
        version: "2.1.322",
        installationId: "inst-1",
        nativeSessionId: SESSION,
        instanceId: "i1",
        displayName: "claude",
        state: "running",
      },
      box.env,
    );
    const sent = await send({ target: handle, message: "hi" }, box.env, box.dir);
    assert.equal(sent.exitCode, 0);
    assert.equal(sent.output.route, "mailbox");
  },
);
