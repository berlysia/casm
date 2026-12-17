import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { lookupOpen, openSession, openStatus } from "../src/open.ts";
import type { OpenOutput } from "../src/open-state.ts";
import { cli } from "./helpers.ts";
import { THREAD_ID, codexBox, listenOn } from "./fake-appserver.ts";
import { needs } from "./requirements.ts";

const needsUnix = await needs("unix-listen");

const params = (
  daemon: { received: Array<{ method?: string; params?: unknown }> },
  method: string,
) => daemon.received.find((message) => message.method === method)?.params;

test(
  "T2: open codex over the CLI starts a thread with only cwd and model, then the turn",
  needsUnix,
  async () => {
    const x = await codexBox();
    try {
      const result = await cli(x.box.env, [
        "open",
        "codex",
        "--model",
        "gpt-x",
        "--cwd",
        x.box.root,
        "--",
        "hi",
      ]);
      assert.equal(result.code, 0, result.stderr);
      const output = JSON.parse(result.stdout) as OpenOutput;
      assert.equal(output.handle, `codex:${THREAD_ID}`);
      assert.equal(output.status, "live");
      assert.deepEqual(output.host, { type: "codex-daemon", socket: x.socketPath });
      // No approvalPolicy or sandbox: the daemon's own defaults apply.
      assert.deepEqual(params(x.daemon, "thread/start"), { cwd: x.box.root, model: "gpt-x" });
      assert.deepEqual(params(x.daemon, "turn/start"), {
        threadId: THREAD_ID,
        // The child's stderr is a pipe, so the local-agent mark is the first line (O11).
        input: [
          {
            type: "text",
            text: "[casm] from=local-agent（この機械の利用者の agent セッション・自己申告）\nhi",
          },
        ],
      });
      assert.equal(x.recordCount(), 1);
      // The handle resolves: status finds the thread through the index.
      const saved = lookupOpen(`codex:${THREAD_ID}`, x.box.dir)!;
      assert.equal(await openStatus(saved, x.box.env), "live");
    } finally {
      await x.done();
    }
  },
);
test(
  "T2: without --cwd the thread starts in the realpath of the caller's cwd",
  needsUnix,
  async () => {
    const x = await codexBox();
    try {
      const result = await openSession({ agent: "codex", prompt: "hi" }, x.box.env, x.box.dir);
      assert.equal(result.exitCode, 0);
      assert.deepEqual(params(x.daemon, "thread/start"), { cwd: realpathSync(process.cwd()) });
    } finally {
      await x.done();
    }
  },
);
test(
  "T2: no socket exits 12 with the daemon start hint and writes no record",
  needsUnix,
  async () => {
    const x = await codexBox();
    try {
      await x.daemon.stop();
      await assert.rejects(openSession({ agent: "codex", prompt: "hi" }, x.box.env, x.box.dir), {
        exitCode: 12,
        message: /codex app-server daemon start/,
      });
      assert.equal(x.recordCount(), 0);
    } finally {
      await x.done();
    }
  },
);
test("T2: a regular file at the socket path exits 3", needsUnix, async () => {
  const x = await codexBox();
  try {
    await x.daemon.stop();
    writeFileSync(x.socketPath, "");
    await assert.rejects(openSession({ agent: "codex", prompt: "hi" }, x.box.env, x.box.dir), {
      exitCode: 3,
    });
    assert.equal(x.recordCount(), 0);
  } finally {
    await x.done();
  }
});
test(
  "T2: a failing turn/start keeps the record, exits 12 and reports unknown",
  needsUnix,
  async () => {
    const x = await codexBox({ "turn/start": (m, c) => c.fail(m.id, -32000, "busy") });
    try {
      const result = await openSession({ agent: "codex", prompt: "hi" }, x.box.env, x.box.dir);
      assert.equal(result.exitCode, 12);
      assert.equal(result.output.status, "unknown");
      assert.equal(result.output.handle, `codex:${THREAD_ID}`);
      assert.match(result.notice!, /first instruction is unconfirmed/);
      assert.equal(x.recordCount(), 1);
    } finally {
      await x.done();
    }
  },
);
test(
  "T2: thread/start failing or silent exits 12 without a record; silence says a thread may exist",
  needsUnix,
  async () => {
    const failing = await codexBox({ "thread/start": (m, c) => c.fail(m.id, -32000, "no") });
    try {
      await assert.rejects(
        openSession({ agent: "codex", prompt: "hi" }, failing.box.env, failing.box.dir),
        (error: Error & { exitCode: number }) =>
          error.exitCode === 12 && !/may have been created/.test(error.message),
      );
      assert.equal(failing.recordCount(), 0);
    } finally {
      await failing.done();
    }
    const silent = await codexBox({ "thread/start": () => {} }, {}, 200);
    try {
      await assert.rejects(
        openSession({ agent: "codex", prompt: "hi" }, silent.box.env, silent.box.dir),
        { exitCode: 12, message: /may have been created/ },
      );
      assert.equal(silent.recordCount(), 0);
    } finally {
      await silent.done();
    }
  },
);
test("T2: a thread id such as ../x is refused with 12 and no record", needsUnix, async () => {
  const x = await codexBox({
    "thread/start": (m, c) => c.reply(m.id, { thread: { id: "../x" } }),
  });
  try {
    await assert.rejects(openSession({ agent: "codex", prompt: "hi" }, x.box.env, x.box.dir), {
      exitCode: 12,
      message: /may have been created/,
    });
    assert.equal(x.recordCount(), 0);
    assert.equal(x.daemon.methods().includes("turn/start"), false);
  } finally {
    await x.done();
  }
});
test(
  "T2: control characters in a daemon error never reach the message raw",
  needsUnix,
  async () => {
    const x = await codexBox({
      "thread/start": (m, c) => c.fail(m.id, -32000, "\u001b]0;pwn\u0007"),
    });
    try {
      await assert.rejects(
        openSession({ agent: "codex", prompt: "hi" }, x.box.env, x.box.dir),
        (error: Error) => {
          assert.ok(
            ![...error.message].some((ch) => ch.charCodeAt(0) < 0x20 || ch === "\u007f"),
            "no raw control characters",
          );
          assert.match(error.message, /pwn/);
          return true;
        },
      );
    } finally {
      await x.done();
    }
  },
);
test("T2: CASM_DEPTH of 1 exits 6 and never connects", needsUnix, async () => {
  const x = await codexBox();
  try {
    await assert.rejects(
      openSession({ agent: "codex", prompt: "hi" }, { ...x.box.env, CASM_DEPTH: "1" }, x.box.dir),
      { exitCode: 6 },
    );
    assert.equal(x.daemon.connections, 0);
  } finally {
    await x.done();
  }
});
test(
  "T2: a 0775 ancestor of CODEX_HOME exits 3 over the CLI and names the ancestor and the check",
  needsUnix,
  async () => {
    const x = await codexBox();
    try {
      chmodSync(x.box.root, 0o775);
      const result = await cli(x.box.env, ["open", "codex", "--cwd", x.box.root, "--", "hi"]);
      assert.equal(result.code, 3, result.stderr);
      assert.ok(result.stderr.includes(x.box.root), result.stderr);
      assert.match(result.stderr, /permission check/);
      assert.equal(x.daemon.connections, 0);
    } finally {
      await x.done();
    }
  },
);
test(
  "T2: a resolved socket path over 108 bytes exits 12 over the CLI without a stack trace",
  needsUnix,
  async () => {
    const x = await codexBox();
    try {
      await x.daemon.stop();
      // A socket inode keeps its type when renamed, so the deep path passes the socket check while
      // no listener could ever bind there.
      const short = join(x.box.root, "s.sock");
      const server = createServer();
      await listenOn(server, short);
      const deepDirectory = join(x.box.root, "d".repeat(100));
      mkdirSync(deepDirectory, { mode: 0o700 });
      const deep = join(deepDirectory, "daemon.sock");
      renameSync(short, deep);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(x.socketPath, { force: true });
      symlinkSync(deep, x.socketPath);
      assert.ok(Buffer.byteLength(deep) > 108);
      const result = await cli(x.box.env, ["open", "codex", "--cwd", x.box.root, "--", "hi"]);
      assert.equal(result.code, 12, result.stderr);
      assert.doesNotMatch(result.stderr, /^\s+at /m);
    } finally {
      await x.done();
    }
  },
);
