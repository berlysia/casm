import assert from "node:assert/strict";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { describe, it } from "node:test";
import { join } from "node:path";
import type { OpenOutput } from "../src/open-state.ts";
import { processStart } from "../src/state.ts";
import {
  FAKE_CONVERSATION,
  agyBox,
  agyLines,
  agyLog,
  alive,
  processesMatching,
  waitFor,
} from "./fake-agy-stream.ts";
import { cli } from "./helpers.ts";
import { needs } from "./requirements.ts";

const needsUnixAndList = await needs("unix-listen", "ps-list");
const needsUnixAndPs = await needs("unix-listen", "ps");
const needsUnix = await needs("unix-listen");

const MARK = "[casm] from=local-agent（この機械の利用者の agent セッション・自己申告）\n";
type Box = Awaited<ReturnType<typeof agyBox>>;
const openArgs = (x: Box, ...extra: string[]): string[] => [
  "open",
  "agy",
  "--cwd",
  x.box.root,
  ...extra,
];
const fakePid = (x: Box): number => agyLog(x.box.env).find((entry) => entry.pid)!.pid!;
const fakePids = (x: Box): number[] =>
  agyLog(x.box.env).flatMap((entry) => (entry.pid ? [entry.pid] : []));
const hostsOf = (x: Box): number[] => processesMatching("__open-agy-host", x.box.dir);
function fileTail(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(bytes, size));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}
const gone = async (pids: number[], ms: number): Promise<void> =>
  await waitFor(() => pids.every((pid) => !alive(pid)), ms);

describe("T1: open agy", { concurrency: true }, () => {
  it(
    "starts agy with the stream-json argv and one body line, and leaves a live host",
    needsUnixAndPs,
    async () => {
      const x = await agyBox();
      try {
        const body = 'a\nb {"event":"x"}';
        const result = await cli(x.box.env, [...openArgs(x, "--model", "m1"), "--", body]);
        assert.equal(result.code, 0, result.stderr);
        const output = JSON.parse(result.stdout) as OpenOutput;
        assert.equal(output.handle, `agy:${FAKE_CONVERSATION}`);
        const host = output.host as {
          type: string;
          pid: number;
          processStart: string | null;
          controlSocket: string;
          logFile: string;
        };
        assert.equal(host.type, "agy-host");
        assert.equal(host.processStart, processStart(host.pid));
        assert.equal(host.controlSocket.startsWith(join(x.box.dir, "s")), true);
        assert.deepEqual(agyLog(x.box.env)[0]!.argv, [
          "--remote-control",
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--model",
          "m1",
          "-p=",
        ]);
        const lines = agyLines(x.box.env);
        assert.equal(lines.length, 1);
        const sent = JSON.parse(lines[0]!) as { event: string; message: { content: string } };
        assert.equal(sent.event, "user");
        assert.equal(sent.message.content, `${MARK}${body}`);
        // casm open has exited by now; the host and agy stay.
        assert.equal(alive(host.pid), true);
        assert.equal(alive(fakePid(x)), true);
        assert.equal(x.records().length, 1);
        assert.equal(statSync(join(x.box.dir, "s")).mode & 0o777, 0o700);
        assert.equal(statSync(host.logFile).mode & 0o777, 0o600);
      } finally {
        await x.stop();
      }
    },
  );
  it("exits 12 and leaves nothing when no conversation id comes", needsUnixAndList, async () => {
    const x = await agyBox({ FAKE_AGY_NO_ID: "1", CASM_OPEN_AGY_TIMEOUT_MS: "1000" });
    try {
      const result = await cli(x.box.env, [...openArgs(x), "--", "hi"]);
      assert.equal(result.code, 12, result.stderr);
      assert.equal(x.recordFiles().length, 0);
      await gone([...hostsOf(x), ...fakePids(x)], 2000);
      assert.deepEqual(hostsOf(x), []);
    } finally {
      await x.stop();
    }
  });
  it("exits 12 with agy's stderr when agy dies before the id", needsUnix, async () => {
    const x = await agyBox({ FAKE_AGY_EXIT_EARLY: "1" });
    try {
      const result = await cli(x.box.env, [...openArgs(x), "--", "hi"]);
      assert.equal(result.code, 12, result.stderr);
      assert.match(result.stderr, /boom/);
      assert.equal(x.recordFiles().length, 0);
    } finally {
      await x.stop();
    }
  });
  it("refuses a state directory whose socket path is too long, without starting agy", async () => {
    const x = await agyBox();
    try {
      const long = join(x.box.root, "a".repeat(60), "b".repeat(60));
      const result = await cli({ ...x.box.env, XDG_STATE_HOME: long }, [
        ...openArgs(x),
        "--",
        "hi",
      ]);
      assert.equal(result.code, 3, result.stderr);
      assert.deepEqual(agyLog(x.box.env), []);
    } finally {
      await x.stop();
    }
  });
  it("keeps the log within 10 MiB and ends it with agy's last line", needsUnix, async () => {
    const x = await agyBox({ FAKE_AGY_FLOOD: String(12 * 1024 * 1024) });
    try {
      const result = await cli(x.box.env, [...openArgs(x), "--", "hi"]);
      assert.equal(result.code, 0, result.stderr);
      const logFile = (x.records()[0]!.host as { logFile: string }).logFile;
      await waitFor(() => fileTail(logFile, 64).endsWith('"num_turns":1}}\n'), 2500);
      assert.equal(statSync(logFile).size <= 10 * 1024 * 1024, true);
    } finally {
      await x.stop();
    }
  });
  it("stops agy and removes the socket on SIGTERM", needsUnix, async () => {
    const x = await agyBox();
    try {
      const result = await cli(x.box.env, [...openArgs(x), "--", "hi"]);
      assert.equal(result.code, 0, result.stderr);
      const host = x.records()[0]!.host as { pid: number; controlSocket: string };
      const agy = fakePid(x);
      process.kill(host.pid, "SIGTERM");
      await gone([host.pid, agy], 2000);
      assert.throws(() => statSync(host.controlSocket), { code: "ENOENT" });
    } finally {
      await x.stop();
    }
  });
  it("kills an agy that ignores SIGTERM", needsUnix, async () => {
    const x = await agyBox({ FAKE_AGY_IGNORE_TERM: "1" });
    try {
      const result = await cli(x.box.env, [...openArgs(x), "--", "hi"]);
      assert.equal(result.code, 0, result.stderr);
      const host = x.records()[0]!.host as { pid: number };
      const agy = fakePid(x);
      process.kill(host.pid, "SIGTERM");
      await gone([host.pid, agy], 4000);
    } finally {
      await x.stop();
    }
  });
  it(
    "survives 2 MiB of output without a newline and still times out with 12",
    needsUnixAndList,
    async () => {
      const x = await agyBox({
        FAKE_AGY_NO_ID: "1",
        FAKE_AGY_NOLF: String(2 * 1024 * 1024),
        CASM_OPEN_AGY_TIMEOUT_MS: "1000",
      });
      try {
        const result = await cli(x.box.env, [...openArgs(x), "--", "hi"]);
        assert.equal(result.code, 12, result.stderr);
        await gone([...hostsOf(x), ...fakePids(x)], 2000);
      } finally {
        await x.stop();
      }
    },
  );
});
