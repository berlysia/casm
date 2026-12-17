import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { hostname, userInfo } from "node:os";
import { describe, it } from "node:test";
import { join } from "node:path";
import { sendToAgyHost } from "../src/open-agy-host.ts";
import { findOpenRecord } from "../src/open-state.ts";
import type { OpenOutput } from "../src/open-state.ts";
import { ensurePrivateSubdir, handleKey } from "../src/state.ts";
import {
  FAKE_CONVERSATION,
  agyBox,
  agyLines,
  agyLog,
  alive,
  fakeTurn,
  processesMatching,
  waitFor,
} from "./fake-agy-stream.ts";
import { cli } from "./helpers.ts";
import { needs } from "./requirements.ts";

const needsUnix = await needs("unix-listen");
const needsUnixAndList = await needs("unix-listen", "ps-list");

const MARK = "[casm] from=local-agent（この機械の利用者の agent セッション・自己申告）\n";
const HANDLE = `agy:${FAKE_CONVERSATION}`;
type Box = Awaited<ReturnType<typeof agyBox>>;
async function openOne(x: Box, prompt = "hi") {
  const result = await cli(x.box.env, ["open", "agy", "--cwd", x.box.root, "--", prompt]);
  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout) as OpenOutput;
  const host = output.host as { pid: number; controlSocket: string; logFile: string };
  const results = (): number =>
    (readFileSync(host.logFile, "utf8").match(/"event":"result"/g) ?? []).length;
  return { output, host, results };
}
const content = (line: string): string =>
  (JSON.parse(line) as { message: { content: string } }).message.content;
const shapes = (lines: string[]): string[] =>
  [
    ...new Set(
      lines.map((line) => {
        const parsed = JSON.parse(line) as Record<string, Record<string, unknown> | string>;
        const payload = parsed[parsed.event as string];
        return `${parsed.event}:${Object.keys(parsed).toSorted()}/${
          typeof payload === "object" ? Object.keys(payload).toSorted() : ""
        }`;
      }),
    ),
  ].toSorted();

describe("T2: send, status and ls for an open agy session", { concurrency: true }, () => {
  it("delivers a second line, marks the first, and reports accepted", needsUnix, async () => {
    const x = await agyBox();
    try {
      const opened = await openOne(x);
      await waitFor(() => opened.results() === 1);
      const result = await cli(x.box.env, ["send", HANDLE, "--", "two"]);
      assert.equal(result.code, 0, result.stderr);
      assert.equal((JSON.parse(result.stdout) as { state: string }).state, "accepted");
      await waitFor(() => opened.results() === 2);
      const lines = agyLines(x.box.env);
      assert.equal(lines.length, 2);
      assert.equal(content(lines[0]!), `${MARK}hi`);
      assert.match(content(lines[1]!), /two$/);
    } finally {
      await x.stop();
    }
  });
  it("sends a body with newlines and a fake event as one line", needsUnix, async () => {
    const x = await agyBox();
    try {
      await openOne(x);
      const body = 'a\n{"event":"result"}\nb';
      const result = await cli(x.box.env, ["send", HANDLE, "--", body]);
      assert.equal(result.code, 0, result.stderr);
      await waitFor(() => agyLines(x.box.env).length === 2);
      const lines = agyLines(x.box.env);
      assert.equal(lines.length, 2);
      assert.equal(content(lines[1]!).endsWith(body), true);
      assert.equal(content(lines[1]!).startsWith("[casm] from="), true);
    } finally {
      await x.stop();
    }
  });
  it(
    "refuses a record whose control socket is outside the state directory",
    needsUnix,
    async () => {
      const x = await agyBox();
      try {
        const opened = await openOne(x);
        const evil = join(x.box.root, "evil.sock");
        let connections = 0;
        const server = createServer(() => void (connections += 1));
        await new Promise<void>((resolve) => server.listen(evil, resolve));
        const file = join(x.box.dir, "open", `${opened.output.casmId}.json`);
        const saved = JSON.parse(readFileSync(file, "utf8")) as { host: { controlSocket: string } };
        saved.host.controlSocket = evil;
        writeFileSync(file, `${JSON.stringify(saved)}\n`);
        const result = await cli(x.box.env, ["send", HANDLE, "--", "two"]);
        server.close();
        assert.equal(result.code, 3, result.stderr);
        assert.equal(connections, 0);
        assert.equal(agyLines(x.box.env).length, 1);
      } finally {
        await x.stop();
      }
    },
  );
  it("refuses a control socket replaced by a symlink to another socket", needsUnix, async () => {
    const x = await agyBox();
    try {
      const opened = await openOne(x);
      const evil = join(x.box.root, "evil.sock");
      let connections = 0;
      const server = createServer(() => void (connections += 1));
      await new Promise<void>((resolve) => server.listen(evil, resolve));
      rmSync(opened.host.controlSocket);
      symlinkSync(evil, opened.host.controlSocket);
      const result = await cli(x.box.env, ["send", HANDLE, "--", "two"]);
      server.close();
      assert.equal(result.code, 3, result.stderr);
      assert.match(result.stderr, /not a socket/);
      assert.equal(result.stderr.includes(opened.host.controlSocket), true, result.stderr);
      assert.equal(connections, 0);
      assert.equal(agyLines(x.box.env).length, 1);
    } finally {
      await x.stop();
    }
  });
  it("refuses a control socket replaced by a regular file", needsUnix, async () => {
    const x = await agyBox();
    try {
      const opened = await openOne(x);
      rmSync(opened.host.controlSocket);
      writeFileSync(opened.host.controlSocket, "");
      const result = await cli(x.box.env, ["send", HANDLE, "--", "two"]);
      assert.equal(result.code, 3, result.stderr);
      assert.match(result.stderr, /not a socket/);
      assert.equal(result.stderr.includes(opened.host.controlSocket), true, result.stderr);
      assert.equal(agyLines(x.box.env).length, 1);
    } finally {
      await x.stop();
    }
  });
  it("refuses a control socket owned by another user before connecting", needsUnix, async () => {
    const x = await agyBox();
    try {
      const opened = await openOne(x);
      const record = findOpenRecord(x.box.dir, HANDLE)!;
      await assert.rejects(
        sendToAgyHost(record, "two", x.box.env, x.box.dir, process.getuid!() + 1),
        (error: Error & { exitCode?: number }) => {
          assert.equal(error.exitCode, 3);
          assert.match(error.message, /owner check/);
          assert.equal(error.message.includes(opened.host.controlSocket), true, error.message);
          return true;
        },
      );
      assert.equal(agyLines(x.box.env).length, 1);
    } finally {
      await x.stop();
    }
  });
  it("keeps the connect-failure path when the control socket is missing", needsUnix, async () => {
    const x = await agyBox();
    try {
      const opened = await openOne(x);
      rmSync(opened.host.controlSocket);
      const result = await cli(x.box.env, ["send", HANDLE, "--", "two"]);
      assert.equal(result.code, 7, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(
        result.stderr,
        `casm send: ${HANDLE} へ送る\ncasm: live: agy host is not reachable (ENOENT)\n`,
      );
      assert.equal(agyLines(x.box.env).length, 1);
    } finally {
      await x.stop();
    }
  });
  it(
    "refuses to send when the control socket cannot be inspected (EACCES)",
    { skip: process.getuid?.() === 0 ? "root ignores directory modes" : needsUnix.skip },
    async () => {
      const x = await agyBox();
      const sockets = join(x.box.dir, "s");
      try {
        const opened = await openOne(x);
        const record = findOpenRecord(x.box.dir, HANDLE)!;
        chmodSync(sockets, 0);
        try {
          await assert.rejects(
            sendToAgyHost(record, "two", x.box.env, x.box.dir),
            (error: Error & { exitCode?: number }) => {
              assert.equal(error.exitCode, 3);
              assert.match(error.message, /EACCES/);
              assert.equal(error.message.includes(opened.host.controlSocket), true, error.message);
              return true;
            },
          );
        } finally {
          chmodSync(sockets, 0o700);
        }
        assert.equal(agyLines(x.box.env).length, 1);
      } finally {
        await x.stop();
      }
    },
  );
  it("stops the host and fails when the record cannot be written", needsUnixAndList, async () => {
    const x = await agyBox();
    try {
      const open = ensurePrivateSubdir(x.box.dir, "open");
      // A directory where the handle's index file goes makes the rename fail after the record is written.
      mkdirSync(join(open, `index-${handleKey(HANDLE)}.json`));
      const result = await cli(x.box.env, ["open", "agy", "--cwd", x.box.root, "--", "hi"]);
      assert.notEqual(result.code, 0);
      assert.equal(x.recordFiles().length, 0);
      const pid = agyLog(x.box.env).find((entry) => entry.pid)!.pid!;
      await waitFor(
        () => !alive(pid) && processesMatching("__open-agy-host", x.box.dir).length === 0,
        4000,
      );
    } finally {
      await x.stop();
    }
  });
  it("answers 7 without a state field when the host is gone", needsUnix, async () => {
    const x = await agyBox();
    try {
      const opened = await openOne(x);
      process.kill(opened.host.pid, "SIGTERM");
      await waitFor(() => !alive(opened.host.pid), 2000);
      const result = await cli(x.box.env, ["send", HANDLE, "--", "two"]);
      assert.equal(result.code, 7, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /agy host is not running/);
    } finally {
      await x.stop();
    }
  });
  it("refuses --via mailbox with 7", needsUnix, async () => {
    const x = await agyBox();
    try {
      await openOne(x);
      const result = await cli(x.box.env, ["send", HANDLE, "--via", "mailbox", "--", "two"]);
      assert.equal(result.code, 7, result.stderr);
      assert.match(result.stderr, /mailbox: not supported for agy open sessions/);
    } finally {
      await x.stop();
    }
  });
  it(
    "reports live while the host runs and gone after it stops, in status and ls",
    needsUnix,
    async () => {
      const x = await agyBox();
      try {
        const opened = await openOne(x);
        const status = async (): Promise<string> =>
          (JSON.parse((await cli(x.box.env, ["status", HANDLE])).stdout) as OpenOutput).status;
        assert.equal(await status(), "live");
        const listing = JSON.parse((await cli(x.box.env, ["ls", "--json"])).stdout) as OpenOutput[];
        const row = listing.find((item) => item.kind === "open")!;
        assert.equal(row.agent, "agy");
        assert.equal(row.status, "live");
        process.kill(opened.host.pid, "SIGTERM");
        await waitFor(() => !alive(opened.host.pid), 2000);
        assert.equal(await status(), "gone");
      } finally {
        await x.stop();
      }
    },
  );
  it("refuses to open from inside a worker (CASM_DEPTH=1)", async () => {
    const x = await agyBox();
    try {
      const result = await cli({ ...x.box.env, CASM_DEPTH: "1" }, [
        "open",
        "agy",
        "--cwd",
        x.box.root,
        "--",
        "hi",
      ]);
      assert.equal(result.code, 6, result.stderr);
      assert.deepEqual(agyLog(x.box.env), []);
    } finally {
      await x.stop();
    }
  });
});

describe("T3: fixture", () => {
  const fixture = new URL("./fixtures/agy.stream-json-1.5.22.jsonl", import.meta.url);
  const text = readFileSync(fixture, "utf8");
  const fixtureLines = text.split("\n").filter(Boolean);

  it("has the same events and keys as what the fake prints", () => {
    const fake = [...fakeTurn(1, FAKE_CONVERSATION), ...fakeTurn(2, FAKE_CONVERSATION)].map(
      (line) => line.trimEnd(),
    );
    assert.deepEqual(shapes(fixtureLines), shapes(fake));
  });
  it("holds no paths, user names, host names or real ids", () => {
    assert.doesNotMatch(text, /\/home\/|\/Users\/|\/tmp\//);
    const user = userInfo().username;
    if (user.length >= 3) assert.equal(text.includes(user), false);
    assert.equal(text.includes(hostname()), false);
    const uuids = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [];
    assert.notEqual(uuids.length, 0);
    for (const uuid of uuids) assert.match(uuid, /^00000000-0000-0000-0000-00000000000\d$/);
    // Only the allowlisted keys: no response text, usage or text deltas.
    assert.doesNotMatch(text, /"response"|"usage"|text_delta|duration/);
    assert.equal(JSON.parse(fixtureLines[0]!).init.cwd, "<cwd>");
  });
});
