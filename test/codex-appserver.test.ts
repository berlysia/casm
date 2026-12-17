import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import type { Server } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { checkCodexSocket, connectCodex } from "../src/codex-appserver.ts";
import type { Connection } from "../src/codex-appserver.ts";
import { rpcBudget } from "../src/open-codex.ts";
import { until } from "./helpers.ts";
import { codexHome, listenOn, startFakeAppServer } from "./fake-appserver.ts";
import type { FakeAppServer, Handler } from "./fake-appserver.ts";
import { needs } from "./requirements.ts";

const needsDaemon = await needs("/tmp", "unix-listen");

// Under /tmp, not os.tmpdir(): on macOS tmpdir() is /var/folders/<..>/T/, and the sockets these
// tests bind below it exceed the 104 byte unix socket path limit.
function scratch(): { root: string; cleanup: () => void } {
  const root = realpathSync(mkdtempSync(join("/tmp", "casm-codex-")));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
async function withDaemon(
  setup: (daemon: { socketPath: string }) => Parameters<typeof startFakeAppServer>[0],
  body: (daemon: FakeAppServer, root: string) => Promise<void>,
): Promise<void> {
  const { root, cleanup } = scratch();
  const { socketPath } = codexHome(root);
  const daemon = await startFakeAppServer(setup({ socketPath }));
  try {
    await body(daemon, root);
  } finally {
    await daemon.stop();
    cleanup();
  }
}
const piece = (opcode: number, fin: boolean): Buffer => {
  const header = Buffer.alloc(10);
  header[0] = (fin ? 0x80 : 0) | opcode;
  header[1] = 127;
  header.writeBigUInt64BE(10n * 1024n * 1024n, 2);
  return Buffer.concat([header, Buffer.alloc(10 * 1024 * 1024, 0x20)]);
};
const echo: Handler = (m, c) => c.reply(m.id, { echoed: m.params });
function asConnection(value: Connection | { failed: string }): Connection {
  assert.ok(!("failed" in value), `connect failed: ${"failed" in value ? value.failed : ""}`);
  return value;
}
const options = { clientVersion: "9.9.9", budgetMs: 2000 };

test(
  "T1: initialize, initialized, then the request, and the result comes back",
  needsDaemon,
  async () => {
    await withDaemon(
      ({ socketPath }) => ({ socketPath, handlers: { "thread/read": echo } }),
      async (daemon) => {
        const connection = asConnection(await connectCodex(daemon.path, options));
        const outcome = await connection.request("thread/read", { threadId: "t" });
        assert.deepEqual(outcome, { ok: true, result: { echoed: { threadId: "t" } } });
        assert.deepEqual(daemon.methods(), ["initialize", "initialized", "thread/read"]);
        assert.deepEqual(daemon.received[0]!.params, {
          clientInfo: { name: "casm", title: null, version: "9.9.9" },
          capabilities: null,
        });
        connection.close();
      },
    );
  },
);
test(
  "T1: a 70000 byte body is sent as one 64 bit length frame and arrives intact",
  needsDaemon,
  async () => {
    await withDaemon(
      ({ socketPath }) => ({ socketPath, handlers: { "thread/read": echo } }),
      async (daemon) => {
        const connection = asConnection(await connectCodex(daemon.path, options));
        const text = "あ".repeat(10_000) + "x".repeat(40_000);
        await connection.request("thread/read", { text });
        const big = daemon.frames.find((frame) => frame.length > 70_000 - 1)!;
        assert.equal(big.lengthForm, 64);
        assert.deepEqual(daemon.received.at(-1)!.params, { text });
        connection.close();
      },
    );
  },
);
test(
  "T1: a ping and a notification before the answer get a pong and are not mistaken for it",
  needsDaemon,
  async () => {
    await withDaemon(
      ({ socketPath }) => ({
        socketPath,
        handlers: {
          "thread/read": (m, c) => {
            c.ping();
            c.send({ method: "thread/status/changed", params: { id: m.id, result: "no" } });
            // Shaped like a response but carrying a method: it is a notification.
            c.send({ id: 99, method: "x", result: {} });
            c.send({ id: 1234, result: "unknown id" });
            c.reply(m.id, "real");
          },
        },
      }),
      async (daemon) => {
        const connection = asConnection(await connectCodex(daemon.path, options));
        assert.deepEqual(await connection.request("thread/read", {}), { ok: true, result: "real" });
        await until(() => daemon.pongs > 0);
        assert.equal(daemon.pongs, 1);
        connection.close();
      },
    );
  },
);
let live: FakeAppServer | undefined;
test(
  "T1: a server request is refused with -32601 and the original request still completes",
  needsDaemon,
  async () => {
    await withDaemon(
      ({ socketPath }) => ({
        socketPath,
        handlers: {
          "thread/start": (m, c) => {
            c.send({ id: 1, method: "item/commandExecution/requestApproval", params: {} });
            // Wait for the refusal before answering so the order is observable.
            const wait = setInterval(() => {
              if (live?.received.some((r) => r.id === 1 && r.error !== undefined)) {
                clearInterval(wait);
                c.reply(m.id, { thread: { id: "t" } });
              }
            }, 5);
          },
        },
      }),
      async (started) => {
        live = started;
        const connection = asConnection(await connectCodex(started.path, options));
        const outcome = await connection.request("thread/start", {});
        assert.deepEqual(outcome, { ok: true, result: { thread: { id: "t" } } });
        const refusal = started.received.find(
          (r) => r.method === undefined && r.error !== undefined,
        );
        assert.deepEqual(refusal, {
          id: 1,
          error: { code: -32601, message: "not supported by casm" },
        });
        assert.equal(
          started.received.filter((r) => r.result !== undefined || r.approved !== undefined).length,
          0,
        );
        connection.close();
      },
    );
  },
);

test(
  "T1: no Upgrade answer, or no answer to the request, fails within a second on a 200 ms budget",
  needsDaemon,
  async () => {
    await withDaemon(
      ({ socketPath }) => ({ socketPath, upgrade: "silent" }),
      async (silent) => {
        const started = performance.now();
        const result = await connectCodex(silent.path, { ...options, budgetMs: 200 });
        assert.ok("failed" in result);
        assert.ok(performance.now() - started < 1000);
      },
    );
    await withDaemon(
      ({ socketPath }) => ({ socketPath }),
      async (quiet) => {
        const connection = asConnection(
          await connectCodex(quiet.path, { ...options, budgetMs: 200 }),
        );
        const started = performance.now();
        assert.deepEqual(await connection.request("thread/read", {}), {
          ok: false,
          kind: "timeout",
        });
        assert.ok(performance.now() - started < 1000);
        // After the budget is gone later requests fail at once.
        assert.deepEqual(await connection.request("thread/read", {}), {
          ok: false,
          kind: "timeout",
        });
        // The socket was destroyed: the daemon sees it close.
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(quiet.closed, 1);
      },
    );
  },
);
test("T1: notifications every 50 ms do not extend a 300 ms budget", needsDaemon, async () => {
  await withDaemon(
    ({ socketPath }) => ({
      socketPath,
      handlers: {
        "thread/read": (_m, c) => {
          const tick = setInterval(() => c.send({ method: "tick", params: {} }), 50);
          tick.unref();
        },
      },
    }),
    async (daemon) => {
      const connection = asConnection(
        await connectCodex(daemon.path, { ...options, budgetMs: 300 }),
      );
      const started = performance.now();
      assert.deepEqual(await connection.request("thread/read", {}), {
        ok: false,
        kind: "timeout",
      });
      assert.ok(performance.now() - started < 1000);
    },
  );
});
test("T1: a disconnect right after the request is received gives closed", needsDaemon, async () => {
  await withDaemon(
    ({ socketPath }) => ({ socketPath, handlers: { "thread/read": (_m, c) => c.destroy() } }),
    async (daemon) => {
      const connection = asConnection(await connectCodex(daemon.path, options));
      const started = performance.now();
      assert.deepEqual(await connection.request("thread/read", {}), { ok: false, kind: "closed" });
      assert.ok(performance.now() - started < 1000);
      assert.deepEqual(await connection.request("thread/read", {}), { ok: false, kind: "closed" });
    },
  );
  // A close frame is a disconnect too.
  await withDaemon(
    ({ socketPath }) => ({ socketPath, handlers: { "thread/read": (_m, c) => c.close() } }),
    async (daemon) => {
      const connection = asConnection(await connectCodex(daemon.path, options));
      assert.deepEqual(await connection.request("thread/read", {}), { ok: false, kind: "closed" });
    },
  );
});
test(
  "T1: a frame header declaring 2^40 bytes fails at once without waiting for a body",
  needsDaemon,
  async () => {
    await withDaemon(
      ({ socketPath }) => ({
        socketPath,
        handlers: {
          "thread/read": (_m, c) => {
            const header = Buffer.alloc(10);
            header[0] = 0x81;
            header[1] = 127;
            header.writeBigUInt64BE(1n << 40n, 2);
            c.raw(header);
          },
        },
      }),
      async (daemon) => {
        const connection = asConnection(
          await connectCodex(daemon.path, { ...options, budgetMs: 5000 }),
        );
        const started = performance.now();
        assert.deepEqual(await connection.request("thread/read", {}), {
          ok: false,
          kind: "closed",
        });
        assert.ok(performance.now() - started < 1000);
      },
    );
  },
);
test(
  "T1: continuation frames over 16 MiB in total fail, and a masked server frame fails",
  needsDaemon,
  async () => {
    await withDaemon(
      ({ socketPath }) => ({
        socketPath,
        handlers: {
          "thread/read": (_m, c) => {
            c.raw(piece(1, false));
            c.raw(piece(0, true));
          },
        },
      }),
      async (daemon) => {
        // 20 MiB crosses the socket before the limit trips; under a parallel run on macOS that took
        // over the shared 2 s budget. The check ends when the limit trips, so a wide budget is free.
        const connection = asConnection(
          await connectCodex(daemon.path, { ...options, budgetMs: 10_000 }),
        );
        assert.deepEqual(await connection.request("thread/read", {}), {
          ok: false,
          kind: "closed",
        });
      },
    );
    await withDaemon(
      ({ socketPath }) => ({
        socketPath,
        handlers: {
          "thread/read": (_m, c) => c.raw(Buffer.from([0x81, 0x80 | 2, 1, 2, 3, 4, 0x7b, 0x7d])),
        },
      }),
      async (daemon) => {
        const connection = asConnection(await connectCodex(daemon.path, options));
        assert.deepEqual(await connection.request("thread/read", {}), {
          ok: false,
          kind: "closed",
        });
      },
    );
  },
);
// Real-machine layout: <home>/app-server-control/ (0700) holds a symlink to a socket in a private
// directory. Everything lives under a 0700 root so the developer's own $HOME modes do not matter.
type Layout = { root: string; env: NodeJS.ProcessEnv; link: string; target: string };
async function withLayout(
  body: (
    make: (name: string, targetParts?: string[]) => Promise<Layout>,
    root: string,
  ) => Promise<void>,
): Promise<void> {
  const { root, cleanup } = scratch();
  chmodSync(root, 0o700);
  const servers: Server[] = [];
  const make = async (name: string, targetParts = ["tgt"]): Promise<Layout> => {
    const home = join(root, name);
    const directory = join(home, "app-server-control");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const targetDir = join(root, name + "-t", ...targetParts);
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const target = join(targetDir, "s.sock");
    const server = createServer();
    servers.push(server);
    await listenOn(server, target);
    const link = join(directory, "app-server-control.sock");
    symlinkSync(target, link);
    return { root, env: { HOME: join(root, "nohome"), CODEX_HOME: home }, link, target };
  };
  try {
    await body(make, root);
  } finally {
    for (const server of servers) server.close();
    cleanup();
  }
}
const kindOf = (env: NodeJS.ProcessEnv, uid?: number): string => checkCodexSocket(env, uid).kind;

test(
  "T1: socket check: a link to a private socket is ok and resolves to the target; direct sockets and missing ones too",
  needsDaemon,
  async () => {
    await withLayout(async (make, root) => {
      const real = await make("a");
      assert.deepEqual(checkCodexSocket(real.env), { kind: "ok", path: real.target });
      // Nothing at all, and an empty app-server-control/, are absent.
      assert.deepEqual(checkCodexSocket({ HOME: root, CODEX_HOME: join(root, "none") }), {
        kind: "absent",
      });
      mkdirSync(join(root, "empty", "app-server-control"), { recursive: true, mode: 0o700 });
      assert.deepEqual(checkCodexSocket({ HOME: root, CODEX_HOME: join(root, "empty") }), {
        kind: "absent",
      });
      // A socket placed directly (no link) passes the same steps.
      const directHome = join(root, "direct");
      const directory = join(directHome, "app-server-control");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const server = createServer();
      const socket = join(directory, "app-server-control.sock");
      await listenOn(server, socket);
      try {
        assert.deepEqual(checkCodexSocket({ HOME: root, CODEX_HOME: directHome }), {
          kind: "ok",
          path: socket,
        });
      } finally {
        server.close();
      }
    });
  },
);
test(
  "T1: socket check: the fake daemon behind a link is reached through check.path",
  needsDaemon,
  async () => {
    await withDaemon(
      ({ socketPath }) => ({ socketPath, handlers: { "thread/read": echo } }),
      async (daemon, root) => {
        const check = checkCodexSocket({ HOME: root, CODEX_HOME: join(root, "codex-home") });
        assert.deepEqual(check, { kind: "ok", path: daemon.path });
        assert.ok(check.kind === "ok");
        const connection = asConnection(await connectCodex(check.path, options));
        assert.equal((await connection.request("thread/read", {})).ok, true);
        connection.close();
      },
    );
  },
);
test("T1: socket check: unsafe and absent layouts", needsDaemon, async () => {
  await withLayout(async (make, root) => {
    // The directory holding the link is open to others, or is itself a symlink.
    const open = await make("open");
    chmodSync(join(root, "open", "app-server-control"), 0o777);
    assert.equal(kindOf(open.env), "unsafe");
    const linked = await make("linked");
    const realDirectory = join(root, "linked", "real");
    renameSync(join(root, "linked", "app-server-control"), realDirectory);
    symlinkSync(realDirectory, join(root, "linked", "app-server-control"));
    assert.equal(kindOf(linked.env), "unsafe");
    // The target's parent is group-writable.
    const group = await make("group");
    chmodSync(join(root, "group-t", "tgt"), 0o770);
    assert.equal(kindOf(group.env), "unsafe");
    // The target is a regular file.
    const file = await make("file");
    rmSync(file.target);
    writeFileSync(file.target, "");
    assert.equal(kindOf(file.env), "unsafe");
    // Dangling link: absent. Link to itself (ELOOP): unsafe.
    const dangling = await make("dangling");
    rmSync(dangling.target);
    assert.equal(kindOf(dangling.env), "absent");
    const loop = await make("loop");
    rmSync(loop.link);
    symlinkSync(loop.link, loop.link);
    assert.equal(kindOf(loop.env), "unsafe");
    // An ancestor of the target open to everyone, without sticky.
    const wide = await make("wide", ["mid", "tgt"]);
    chmodSync(join(root, "wide-t", "mid"), 0o777);
    const verdict = checkCodexSocket(wide.env);
    assert.equal(verdict.kind, "unsafe");
    assert.ok(verdict.kind === "unsafe" && verdict.reason.includes(join(root, "wide-t", "mid")));
    const narrow = await make("narrow", ["mid", "tgt"]);
    chmodSync(join(root, "narrow-t", "mid"), 0o775);
    assert.equal(kindOf(narrow.env), "unsafe");
  });
});
test("T1: socket check: another uid is refused even in the real layout", needsDaemon, async () => {
  await withLayout(async (make) => {
    const real = await make("a");
    assert.equal(kindOf(real.env), "ok");
    const other = (process.getuid?.() ?? 0) + 1;
    const verdict = checkCodexSocket(real.env, other);
    assert.equal(verdict.kind, "unsafe");
    assert.ok(verdict.kind === "unsafe" && verdict.reason.startsWith("owner check:"));
    // The first owner check is on the app-server-control directory.
    assert.ok(
      verdict.kind === "unsafe" &&
        verdict.reason.includes(join(real.env.CODEX_HOME as string, "app-server-control")),
    );
  });
});
test(
  "T1: socket check: CODEX_HOME may be a symlink to a private directory",
  needsDaemon,
  async () => {
    await withLayout(async (make, root) => {
      const real = await make("real");
      symlinkSync(join(root, "real"), join(root, "alias"));
      assert.deepEqual(checkCodexSocket({ HOME: root, CODEX_HOME: join(root, "alias") }), {
        kind: "ok",
        path: real.target,
      });
    });
  },
);
test(
  "T1: socket check: ENOTDIR, a root-owned sticky parent and an open ancestor are unsafe without throwing",
  needsDaemon,
  async () => {
    await withLayout(async (make, root) => {
      writeFileSync(join(root, "plain"), "");
      assert.equal(kindOf({ HOME: root, CODEX_HOME: join(root, "plain", "sub") }), "unsafe");
      // A link straight to a socket in /tmp: its parent is root's sticky directory.
      const home = join(root, "tmp-home");
      mkdirSync(join(home, "app-server-control"), { recursive: true, mode: 0o700 });
      const target = join("/tmp", `casm-check-${process.pid}.sock`);
      const server = createServer();
      await listenOn(server, target);
      try {
        symlinkSync(target, join(home, "app-server-control", "app-server-control.sock"));
        const verdict = checkCodexSocket({ HOME: root, CODEX_HOME: home });
        assert.equal(verdict.kind, "unsafe");
        assert.ok(verdict.kind === "unsafe" && verdict.reason.includes("/tmp"));
      } finally {
        server.close();
        rmSync(target, { force: true });
      }
      const open = await make("open", ["mid", "tgt"]);
      chmodSync(join(root, "open-t", "mid"), 0o775);
      const verdict = checkCodexSocket(open.env);
      assert.ok(verdict.kind === "unsafe" && verdict.reason.includes(join(root, "open-t", "mid")));
    });
  },
);
test(
  "T1: socket check: relative CODEX_HOME is unsafe; empty or unset means ~/.codex",
  needsDaemon,
  async () => {
    await withLayout(async (_make, root) => {
      assert.equal(kindOf({ HOME: root, CODEX_HOME: "rel/dir" }), "unsafe");
      const dotCodex = join(root, ".codex", "app-server-control");
      mkdirSync(dotCodex, { recursive: true, mode: 0o700 });
      const server = createServer();
      const socket = join(dotCodex, "app-server-control.sock");
      await listenOn(server, socket);
      try {
        for (const home of [{ CODEX_HOME: "" }, {}])
          assert.deepEqual(checkCodexSocket({ HOME: root, ...home }), { kind: "ok", path: socket });
      } finally {
        server.close();
      }
    });
  },
);
test(
  "T1: a non-101 answer or a wrong Sec-WebSocket-Accept fails the connection",
  needsDaemon,
  async () => {
    for (const upgrade of ["status-200", "bad-accept"] as const)
      await withDaemon(
        ({ socketPath }) => ({ socketPath, upgrade }),
        async (daemon) => {
          const result = await connectCodex(daemon.path, options);
          assert.ok("failed" in result, upgrade);
        },
      );
  },
);
test("T1: CASM_CODEX_RPC_TIMEOUT_MS that is not a positive integer falls back to 30000", () => {
  for (const bad of ["abc", "0", "-5", "1.5", ""])
    assert.equal(rpcBudget({ CASM_CODEX_RPC_TIMEOUT_MS: bad }), 30_000, bad);
  assert.equal(rpcBudget({}), 30_000);
  assert.equal(rpcBudget({ CASM_CODEX_RPC_TIMEOUT_MS: "250" }), 250);
});
