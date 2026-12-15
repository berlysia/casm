import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { test } from "node:test";
import { cli, sandbox } from "./helpers.ts";
import { hashPrompt } from "../src/state.ts";
import type { SessionOutput } from "../src/run.ts";

test(
  "entrypoint spawn/status/wait/resume/ls use fake CLI and isolated state",
  { timeout: 20000 },
  async () => {
    const box = sandbox();
    try {
      const firstPrompt = "hello from stdin\nsecond line";
      const spawned = await cli(
        box.env,
        ["spawn", "claude", "--read-only", "--cwd", box.root, "--effort", "high", "--", "-"],
        firstPrompt,
      );
      assert.equal(spawned.code, 0, spawned.stderr);
      const session = JSON.parse(spawned.stdout) as SessionOutput;
      assert.equal(session.schemaVersion, 1);
      assert.equal(session.status, "done");
      assert.equal(session.result, firstPrompt);
      assert.equal(session.cwd, realpathSync(box.root));
      assert.equal(session.model, null);
      assert.equal(session.effort, "high");
      assert(session.startedAt !== null && Number.isFinite(Date.parse(session.startedAt)));
      assert(session.finishedAt !== null && Number.isFinite(Date.parse(session.finishedAt)));
      assert.equal(session.board?.access, "none");
      assert.equal(session.turns.length, 1);
      assert.equal(session.turns[0]!.promptSha256, hashPrompt(firstPrompt));
      assert.equal(session.turns[0]!.promptFirstLine, "hello from stdin");
      const status = await cli(box.env, ["status", session.aliases[0]!]);
      assert.equal(status.code, 0, status.stderr);
      assert.deepEqual(JSON.parse(status.stdout), session);
      const waited = await cli(box.env, ["wait", session.handle]);
      assert.equal(waited.code, 0, waited.stderr);
      assert.equal((JSON.parse(waited.stdout) as SessionOutput).status, "done");
      const resumed = await cli(box.env, ["resume", session.handle, "--", "next"]);
      assert.equal(resumed.code, 0, resumed.stderr);
      const resumedSession = JSON.parse(resumed.stdout) as SessionOutput;
      assert.equal(resumedSession.result, "next");
      assert.equal(resumedSession.effort, "high");
      assert.equal(resumedSession.turns.length, 2);
      assert.equal(resumedSession.turns[1]!.promptSha256, hashPrompt("next"));
      assert.equal(resumedSession.turns[1]!.promptFirstLine, "next");
      const listed = await cli(box.env, ["ls", "--json"]);
      assert.equal(listed.code, 0, listed.stderr);
      assert.equal((JSON.parse(listed.stdout) as SessionOutput[]).length, 1);
    } finally {
      box.cleanup();
    }
  },
);
test(
  "CLI validates commands, options, handles and depth before launch",
  { timeout: 20000 },
  async () => {
    const box = sandbox();
    try {
      // Every call is refused before launch, so they run together to stay under the timeout.
      const refused = [
        ["nope"],
        ["toString"],
        ["spawn", "claude", "--bad", "--", "hi"],
        ["status", "codex:..%2Fetc"],
        ["spawn", "claude", "--timeout", "0", "--", "hi"],
        ["spawn", "claude", "--read-only", "--in-place", "--", "hi"],
        ["spawn", "codex", "--read-only", "--effort", "bad", "--", "hi"],
        [
          "spawn",
          "opencode",
          "--read-only",
          "--effort",
          "high",
          "--model",
          "opencode-go/m",
          "--",
          "hi",
        ],
        ["prune", "--days", "-1"],
      ];
      for (const result of await Promise.all(refused.map((args) => cli(box.env, args)))) {
        assert.equal(result.code, 2, result.stderr);
        assert.match(result.stderr, /usage:/);
      }
      assert.equal(
        (await cli({ ...box.env, CASM_DEPTH: "2" }, ["spawn", "claude", "--", "hi"])).code,
        6,
      );
      assert.equal(box.logs().length, 0);
    } finally {
      box.cleanup();
    }
  },
);
test(
  "promptSha256 and promptFirstLine hash raw caller prompt before --board rw decoration",
  { timeout: 20000 },
  async () => {
    const digest = JSON.stringify({
      board: "b1",
      callerTainted: false,
      entries: [
        {
          ts: "2026-11-30T00:00:00Z",
          session: "s1",
          harness: "claude",
          agent: null,
          kind: "finding",
          body: "observed fact",
          basis: null,
        },
      ],
      withheld: 0,
    });
    const box = sandbox({ AGENT_BOARD: "b1", FAKE_DIGEST: digest });
    try {
      const rawPrompt = 'workflow-review: {"nonce":"abc"}\nbody line';
      const spawned = await cli(
        box.env,
        ["spawn", "claude", "--read-only", "--board", "rw", "--", "-"],
        rawPrompt,
      );
      assert.equal(spawned.code, 0, spawned.stderr);
      const session = JSON.parse(spawned.stdout) as SessionOutput;
      assert.equal(session.board?.access, "rw");
      assert.equal(session.turns[0]!.promptSha256, hashPrompt(rawPrompt));
      assert.equal(session.turns[0]!.promptFirstLine, 'workflow-review: {"nonce":"abc"}');
      // Fake CLI echoed the decorated prompt, confirming composePrompt did alter child input.
      assert(session.result!.includes("[casm] agent-board の件"));
      assert(session.result!.includes("[casm] 作業場（agent-board）への書き方:"));
    } finally {
      box.cleanup();
    }
  },
);

test(
  "CLI supports wait <handle>... --any, cancel <handle>, and lastOutputAt",
  { timeout: 10000 },
  async () => {
    const box = sandbox({ CASM_KILL_GRACE_MS: "50" });
    try {
      const slowStart = await cli({ ...box.env, FAKE_MODE: "hang" }, [
        "spawn",
        "claude",
        "--read-only",
        "--background",
        "--",
        "slow",
      ]);
      const fastStart = await cli({ ...box.env, FAKE_DELAY_MS: "20" }, [
        "spawn",
        "codex",
        "--read-only",
        "--background",
        "--",
        "fast",
      ]);
      assert.equal(slowStart.code, 0, slowStart.stderr);
      assert.equal(fastStart.code, 0, fastStart.stderr);
      const slowHandle = (JSON.parse(slowStart.stdout) as SessionOutput).handle;
      const fastHandle = (JSON.parse(fastStart.stdout) as SessionOutput).handle;

      const anyWait = await cli(box.env, ["wait", slowHandle, fastHandle, "--any"]);
      assert.equal(anyWait.code, 0, anyWait.stderr);
      const anyList = JSON.parse(anyWait.stdout) as SessionOutput[];
      assert.equal(anyList.length, 2);
      assert.equal(anyList[0]!.status, "running");
      assert.equal(anyList[0]!.lastOutputAt, null);
      assert.equal(anyList[1]!.status, "done");
      assert(
        anyList[1]!.lastOutputAt !== null && Number.isFinite(Date.parse(anyList[1]!.lastOutputAt)),
      );

      const cancelled = await cli(box.env, ["cancel", slowHandle]);
      assert.equal(cancelled.code, 0, cancelled.stderr);
      const cancelledSession = JSON.parse(cancelled.stdout) as SessionOutput;
      assert.equal(cancelledSession.status, "failed");
      assert.equal(cancelledSession.reason, "cancelled");

      const allWait = await cli(box.env, ["wait", slowHandle, fastHandle]);
      assert.equal(allWait.code, 1, allWait.stderr);
      const allList = JSON.parse(allWait.stdout) as SessionOutput[];
      assert.deepEqual(
        allList.map((s) => s.status),
        ["failed", "done"],
      );

      assert.equal((await cli(box.env, ["wait"])).code, 2);
      assert.equal((await cli(box.env, ["cancel", "claude:missing"])).code, 2);
    } finally {
      box.cleanup();
    }
  },
);
