import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { test } from "node:test";
import { threadMissingError } from "../src/open-codex.ts";
import { saveOpenRecord } from "../src/open-state.ts";
import { send } from "../src/send.ts";
import {
  CODEX_FIXTURE,
  CODEX_UNLOADED_FIXTURE,
  readCodexFixture,
  readUnloadedCodexFixture,
  realMissingError,
  unloadedRow,
} from "./codex-fixture.ts";
import { THREAD_ID, codexBox } from "./fake-appserver.ts";
import type { Handler } from "./fake-appserver.ts";
import { record } from "./open-helpers.ts";
import { needs } from "./requirements.ts";

const needsUnix = await needs("unix-listen");

test("T4: the gone rule matches what the real daemon answered for a missing thread", () => {
  const id = "11111111-2222-3333-4444-555555555555";
  assert.deepEqual(threadMissingError(id), realMissingError(id));
});

test("T4: an archived thread still reads as a thread, so status stays live", () => {
  const archived = readCodexFixture().find((r) => r.case === "read-archived");
  assert.equal(archived?.threadStatus, "notLoaded");
  assert.equal(archived?.error, undefined);
});

test("T4: the fixture holds no user paths, names or real ids", () => {
  const text = readFileSync(CODEX_FIXTURE, "utf8");
  assert.doesNotMatch(text, /\/home\/|\/Users\//);
  const user = userInfo().username;
  if (user.length >= 3) assert.equal(text.includes(user), false);
  assert.equal(text.includes(hostname()), false);
  const uuids = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [];
  for (const uuid of uuids) assert.match(uuid, /^00000000-0000-0000-0000-00000000000\d$/);
});

test("0.172.0 unloaded: thread/read answers a thread whose status.type is notLoaded", () => {
  const row = unloadedRow("read-unloaded");
  assert.equal(row.method, "thread/read");
  assert.deepEqual(row.params, { threadId: "<thread>" });
  const thread = row.result.thread as { id: string; status: { type: string } };
  assert.equal(thread.status.type, "notLoaded");
  assert.equal(typeof thread.id, "string");
});

test("0.172.0 unloaded: thread/resume with excludeTurns answers a thread that is idle", () => {
  const row = unloadedRow("resume-unloaded");
  assert.equal(row.method, "thread/resume");
  assert.deepEqual(row.params, { threadId: "<thread>", excludeTurns: true });
  const thread = row.result.thread as { status: { type: string }; turns: unknown[] };
  assert.equal(thread.status.type, "idle");
  assert.deepEqual(thread.turns, []);
});

test("0.172.0 unloaded: turn/start after the resume is accepted as an inProgress turn", () => {
  const row = unloadedRow("turn-start-after-resume");
  assert.equal(row.method, "turn/start");
  const turn = row.result.turn as { id: string; status: string };
  assert.equal(typeof turn.id, "string");
  assert.equal(turn.status, "inProgress");
  assert.deepEqual(
    readUnloadedCodexFixture().map((r) => r.method),
    ["thread/read", "thread/resume", "turn/start"],
  );
});

const replay =
  (name: string): Handler =>
  (m, c) =>
    c.reply(m.id, unloadedRow(name).result);

test(
  "0.172.0 unloaded: casm resumes then sends turn/start against a daemon replaying the fixture",
  needsUnix,
  async () => {
    const x = await codexBox({
      "thread/read": replay("read-unloaded"),
      "thread/resume": replay("resume-unloaded"),
      "turn/start": replay("turn-start-after-resume"),
    });
    try {
      saveOpenRecord(
        x.box.dir,
        record({
          agent: "codex",
          casmId: "11111111-2222-4333-8444-555555555555",
          nativeId: THREAD_ID,
          aliases: [`codex:${THREAD_ID}`],
          host: { type: "codex-daemon", socket: "/unused" },
        }),
        true,
      );
      const result = await send(
        { target: `codex:${THREAD_ID}`, message: "hi" },
        x.box.env,
        x.box.dir,
      );
      assert.equal(result.exitCode, 0);
      const methods = x.daemon.methods().filter((m) => m !== "initialize" && m !== "initialized");
      assert.deepEqual(methods, ["thread/read", "thread/resume", "turn/start"]);
      const resumeParams = x.daemon.received.find((m) => m.method === "thread/resume")?.params;
      assert.deepEqual(resumeParams, { threadId: THREAD_ID, excludeTurns: true });
    } finally {
      await x.done();
    }
  },
);

test("0.172.0 unloaded: the fixture holds no user paths, names, secrets or real ids", () => {
  const text = readFileSync(CODEX_UNLOADED_FIXTURE, "utf8");
  assert.doesNotMatch(text, /\/home\/|\/Users\//);
  const user = userInfo().username;
  if (user.length >= 3) assert.equal(text.includes(user), false);
  assert.equal(text.includes(hostname()), false);
  const uuids = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [];
  assert.ok(uuids.length > 0);
  for (const uuid of uuids) assert.match(uuid, /^00000000-0000-4000-8000-00000000000\d$/);
});
