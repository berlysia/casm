import assert from "node:assert/strict";
import { test } from "node:test";
import { listOpen, openStatus } from "../src/open.ts";
import { saveOpenRecord } from "../src/open-state.ts";
import type { OpenRecord } from "../src/open-state.ts";
import { threadMissingError } from "../src/open-codex.ts";
import { realMissingError } from "./codex-fixture.ts";
import { send } from "../src/send.ts";
import { cli } from "./helpers.ts";
import { THREAD_ID, codexBox } from "./fake-appserver.ts";
import type { Handler, Rpc } from "./fake-appserver.ts";
import { record } from "./open-helpers.ts";
import { needs } from "./requirements.ts";

const needsUnix = await needs("unix-listen");

const codexRecord = (id = THREAD_ID, casmId = "11111111-2222-4333-8444-555555555555"): OpenRecord =>
  record({
    agent: "codex",
    casmId,
    nativeId: id,
    aliases: [`codex:${id}`],
    host: { type: "codex-daemon", socket: "/unused" },
  });
const threadOf =
  (type: string): Handler =>
  (m, c) =>
    c.reply(m.id, { thread: { id: THREAD_ID, status: { type } } });
const silent: Handler = () => {};
const quick = (env: NodeJS.ProcessEnv, ms: number): NodeJS.ProcessEnv => ({
  ...env,
  CASM_CODEX_RPC_TIMEOUT_MS: String(ms),
});
const sent = (daemon: { methods(): string[] }): string[] =>
  daemon.methods().filter((m) => m !== "initialize" && m !== "initialized");
const paramsOf = (daemon: { received: Rpc[] }, method: string) =>
  daemon.received.find((message) => message.method === method)?.params;

test("T3: status is live, gone or unknown by what thread/read answers", needsUnix, async () => {
  let reply: Handler = threadOf("idle");
  const x = await codexBox({ "thread/read": (m, c) => reply(m, c) });
  try {
    const statusOf = async (env = x.box.env) => await openStatus(codexRecord(), env);
    assert.equal(await statusOf(), "live");
    reply = threadOf("notLoaded");
    assert.equal(await statusOf(), "live");
    reply = (m, c) =>
      c.fail(m.id, realMissingError(THREAD_ID).code, realMissingError(THREAD_ID).message);
    assert.equal(await statusOf(), "gone");
    // The same error for another thread is not this thread being gone.
    reply = (m, c) => c.fail(m.id, realMissingError("x").code, realMissingError("x").message);
    assert.equal(await statusOf(), "unknown");
    reply = (m, c) => c.fail(m.id, -32601, "Method not found");
    assert.equal(await statusOf(), "unknown");
    reply = (m, c) => c.fail(m.id, threadMissingError(THREAD_ID).code, "rollout path not found");
    assert.equal(await statusOf(), "unknown");
    reply = (m, c) => c.fail(m.id, -32000, threadMissingError(THREAD_ID).message);
    assert.equal(await statusOf(), "unknown");
    reply = silent;
    assert.equal(await statusOf(quick(x.box.env, 150)), "unknown");
    // Only the threadId is sent (no includeTurns).
    assert.deepEqual(paramsOf(x.daemon, "thread/read"), { threadId: THREAD_ID });
    await x.daemon.stop();
    assert.equal(await statusOf(), "unknown");
  } finally {
    await x.done();
  }
});
test(
  "T3: ls connects once for five Codex rows and a silent daemon costs one budget",
  needsUnix,
  async () => {
    const x = await codexBox({ "thread/read": silent });
    try {
      for (let index = 0; index < 5; index++)
        saveOpenRecord(
          x.box.dir,
          codexRecord(`thread-${index}`, `1111111${index}-2222-4333-8444-555555555555`),
          true,
        );
      const started = performance.now();
      const rows = await listOpen(x.box.dir, quick(x.box.env, 300));
      assert.ok(performance.now() - started < 1000);
      assert.equal(rows.length, 5);
      assert.deepEqual(new Set(rows.map((row) => row.status)), new Set(["unknown"]));
      assert.equal(x.daemon.connections, 1);
      assert.equal(x.daemon.methods().filter((m) => m === "thread/read").length, 5);
    } finally {
      await x.done();
    }
  },
);
test(
  "T3: an idle thread gets turn/start (through the CLI) and is accepted",
  needsUnix,
  async () => {
    const x = await codexBox({ "thread/read": threadOf("idle") });
    try {
      saveOpenRecord(x.box.dir, codexRecord(), true);
      const result = await cli(x.box.env, [
        "send",
        "--from",
        "claude:me",
        `codex:${THREAD_ID}`,
        "--",
        "hi",
      ]);
      assert.equal(result.code, 0, result.stderr);
      const output = JSON.parse(result.stdout) as { route: string; state: string };
      assert.equal(output.route, "live");
      assert.equal(output.state, "accepted");
      assert.deepEqual(sent(x.daemon), ["thread/read", "turn/start"]);
      const turn = paramsOf(x.daemon, "turn/start") as {
        threadId: string;
        input: Array<{ type: string; text: string }>;
      };
      assert.equal(turn.threadId, THREAD_ID);
      assert.equal(turn.input.length, 1);
      assert.match(turn.input[0]!.text, /^\[casm\] from=claude:me.*\nhi$/s);
    } finally {
      await x.done();
    }
  },
);
test(
  "T3: an active thread with an in-progress latest turn is steered with that turn id",
  needsUnix,
  async () => {
    const x = await codexBox({
      "thread/read": threadOf("active"),
      "thread/turns/list": (m, c) =>
        c.reply(m.id, { data: [{ id: "turn-9", status: "inProgress" }], nextCursor: null }),
    });
    try {
      saveOpenRecord(x.box.dir, codexRecord(), true);
      const result = await send(
        { target: `codex:${THREAD_ID}`, message: "hi" },
        x.box.env,
        x.box.dir,
      );
      assert.equal(result.exitCode, 0);
      assert.deepEqual(sent(x.daemon), ["thread/read", "thread/turns/list", "turn/steer"]);
      assert.deepEqual(paramsOf(x.daemon, "thread/turns/list"), { threadId: THREAD_ID, limit: 1 });
      const steer = paramsOf(x.daemon, "turn/steer") as Record<string, unknown>;
      assert.equal(steer.expectedTurnId, "turn-9");
      assert.equal(steer.threadId, THREAD_ID);
    } finally {
      await x.done();
    }
  },
);
test(
  "T3: an active thread with no turns, or a completed latest turn, gets turn/start",
  needsUnix,
  async () => {
    let turns: unknown[] = [];
    const x = await codexBox({
      "thread/read": threadOf("active"),
      "thread/turns/list": (m, c) => c.reply(m.id, { data: turns, nextCursor: null }),
    });
    try {
      saveOpenRecord(x.box.dir, codexRecord(), true);
      for (const list of [[], [{ id: "turn-1", status: "completed" }]]) {
        turns = list;
        const result = await send(
          { target: `codex:${THREAD_ID}`, message: "hi" },
          x.box.env,
          x.box.dir,
        );
        assert.equal(result.exitCode, 0);
      }
      assert.equal(sent(x.daemon).filter((m) => m === "turn/start").length, 2);
      assert.equal(sent(x.daemon).includes("turn/steer"), false);
    } finally {
      await x.done();
    }
  },
);
test("T3: a failing turn/steer exits 8 and turn/start is not called", needsUnix, async () => {
  const x = await codexBox({
    "thread/read": threadOf("active"),
    "thread/turns/list": (m, c) => c.reply(m.id, { data: [{ id: "t1", status: "inProgress" }] }),
    "turn/steer": (m, c) => c.fail(m.id, -32600, "expected turn id mismatch"),
  });
  try {
    saveOpenRecord(x.box.dir, codexRecord(), true);
    const result = await send(
      { target: `codex:${THREAD_ID}`, message: "hi" },
      x.box.env,
      x.box.dir,
    );
    assert.equal(result.exitCode, 8);
    assert.deepEqual(result.output, {
      route: "live",
      state: "unknown",
      messageId: result.output.messageId,
    });
    assert.equal(sent(x.daemon).filter((m) => m === "turn/steer").length, 1);
    assert.equal(sent(x.daemon).filter((m) => m === "turn/start").length, 0);
  } finally {
    await x.done();
  }
});
test("T3: a disconnect or silence on turn/start exits 8 with unknown", needsUnix, async () => {
  let mode: "drop" | "silent" = "drop";
  const x = await codexBox({
    "thread/read": threadOf("idle"),
    "turn/start": (_m, c) => {
      if (mode === "drop") c.destroy();
    },
  });
  try {
    saveOpenRecord(x.box.dir, codexRecord(), true);
    const dropped = await send(
      { target: `codex:${THREAD_ID}`, message: "hi" },
      x.box.env,
      x.box.dir,
    );
    assert.equal(dropped.exitCode, 8);
    assert.equal(dropped.output.state, "unknown");
    mode = "silent";
    const quiet = await send(
      { target: `codex:${THREAD_ID}`, message: "hi" },
      quick(x.box.env, 200),
      x.box.dir,
    );
    assert.equal(quiet.exitCode, 8);
    assert.equal(quiet.output.state, "unknown");
    // Never resent: each send reached turn/start exactly once.
    assert.equal(sent(x.daemon).filter((m) => m === "turn/start").length, 2);
  } finally {
    await x.done();
  }
});
test(
  "T3: a notLoaded thread is resumed with threadId and excludeTurns only, then gets turn/start",
  needsUnix,
  async () => {
    const x = await codexBox({ "thread/read": threadOf("notLoaded") });
    try {
      saveOpenRecord(x.box.dir, codexRecord(), true);
      const result = await send(
        { target: `codex:${THREAD_ID}`, message: "hi" },
        x.box.env,
        x.box.dir,
      );
      assert.equal(result.exitCode, 0);
      assert.deepEqual(sent(x.daemon), ["thread/read", "thread/resume", "turn/start"]);
      assert.deepEqual(paramsOf(x.daemon, "thread/resume"), {
        threadId: THREAD_ID,
        excludeTurns: true,
      });
    } finally {
      await x.done();
    }
  },
);
test(
  "T3: an unknown thread status exits 8 and neither turn/start nor turn/steer is called",
  needsUnix,
  async () => {
    for (const type of ["futureState", "systemError"]) {
      const x = await codexBox({ "thread/read": threadOf(type) });
      try {
        saveOpenRecord(x.box.dir, codexRecord(), true);
        const result = await send(
          { target: `codex:${THREAD_ID}`, message: "hi" },
          x.box.env,
          x.box.dir,
        );
        assert.equal(result.exitCode, 8, type);
        assert.deepEqual(sent(x.daemon), ["thread/read"]);
      } finally {
        await x.done();
      }
    }
  },
);
test("T3: a thread that no longer exists exits 7", needsUnix, async () => {
  const x = await codexBox({
    "thread/read": (m, c) =>
      c.fail(m.id, realMissingError(THREAD_ID).code, realMissingError(THREAD_ID).message),
  });
  try {
    saveOpenRecord(x.box.dir, codexRecord(), true);
    await assert.rejects(
      send({ target: `codex:${THREAD_ID}`, message: "hi" }, x.box.env, x.box.dir),
      { exitCode: 7 },
    );
    assert.deepEqual(sent(x.daemon), ["thread/read"]);
  } finally {
    await x.done();
  }
});
test(
  "T3: with no socket send exits 7, and --via mailbox exits 7 without connecting",
  needsUnix,
  async () => {
    const x = await codexBox();
    try {
      saveOpenRecord(x.box.dir, codexRecord(), true);
      await assert.rejects(
        send({ target: `codex:${THREAD_ID}`, message: "hi", via: "mailbox" }, x.box.env, x.box.dir),
        { exitCode: 7 },
      );
      assert.equal(x.daemon.connections, 0);
      await x.daemon.stop();
      await assert.rejects(
        send({ target: `codex:${THREAD_ID}`, message: "hi" }, x.box.env, x.box.dir),
        { exitCode: 7 },
      );
    } finally {
      await x.done();
    }
  },
);
