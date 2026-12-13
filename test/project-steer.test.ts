import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claude } from "../src/adapters/claude.ts";
import { codex } from "../src/adapters/codex.ts";
import { send } from "../src/project/human.ts";
import { sweep } from "../src/project/hub.ts";
import {
  inboxOf,
  steerDir,
  steerHookCommand,
  steerHookFor,
  steerInbox,
  steerMode,
} from "../src/project/steer.ts";
import { append, readEvents } from "../src/project/store.ts";
import { newThread, recordLookup, threadView } from "../src/project/thread.ts";
import { readRecord } from "../src/state.ts";
import { IDENTITY, until } from "./helpers.ts";
import { human, hubOnce, projectBox, settle } from "./project-helpers.ts";

// A Claude stand-in that holds its turn (HOLD) until SIGTERM, or answers from FAKE_RESULT_FILE.
function fixture() {
  const box = projectBox(IDENTITY);
  writeFileSync(
    join(box.bin, "claude.ts"),
    `#!/usr/bin/env node
import {existsSync, readFileSync, writeSync} from "node:fs";
const emit = value => writeSync(1, JSON.stringify(value) + "\\n");
const finish = () => emit({type:"result", session_id:"native", result: readFileSync(process.env.FAKE_RESULT_FILE, "utf8"), is_error:false});
process.on("SIGTERM", () => process.exit(0));
emit({type:"system", subtype:"init", session_id:"native", tools:["Read"]});
// HOLD names a file; the turn ends normally once it exists.
if (process.env.HOLD) {
  const timer = setInterval(() => {
    if (!existsSync(process.env.HOLD)) return;
    clearInterval(timer);
    finish();
  }, 20);
} else finish();`,
  );
  box.setResult('@casm {"kind":"state","state":"review_ready"}');
  return box;
}
type Box = ReturnType<typeof fixture>;
async function working(box: Box) {
  const created = await newThread(
    box.dir,
    { ...box.env, HOLD: join(box.root, "release") },
    { project: "demo", agent: "claude", origin: "human", brief: "調査", mode: "read-only" },
  );
  await until(() => readRecord(box.dir, created.casmId).nativeId === "native", 5000);
  assert.equal(threadView(box.dir, "demo", created.thread).state, "working");
  return created;
}
function runHook(box: Box, casmId: string) {
  return spawnSync("/bin/sh", ["-c", steerHookCommand(box.dir, casmId)], {
    encoding: "utf8",
    env: box.env,
  });
}

test("each worker names how a running turn takes new messages", () => {
  assert.equal(steerMode("claude"), "hook");
  assert.equal(steerMode("codex"), "hook");
  assert.equal(steerMode("agy"), "interrupt");
  assert.equal(steerMode("opencode"), "interrupt");
  assert.equal(steerMode("claude-cloud"), null);
});

test("claude and codex runs carry the hook only when asked", () => {
  const base = { prompt: "p", write: false, nativeId: null, model: null, instructions: "i" };
  const settings = (argv: string[]) =>
    JSON.parse(argv[argv.indexOf("--settings") + 1]!) as { hooks?: unknown; sandbox: unknown };
  assert.equal(settings(claude.argv(base)).hooks, undefined);
  const hooked = settings(claude.argv({ ...base, steerHook: "echo 'x'" }));
  assert.deepEqual(hooked.hooks, {
    PostToolUse: [{ hooks: [{ type: "command", command: "echo 'x'", timeout: 10 }] }],
  });
  assert.ok(hooked.sandbox);
  assert.ok(!codex.argv(base).includes("--dangerously-bypass-hook-trust"));
  const argv = codex.argv({ ...base, nativeId: "n", steerHook: `a "b" \\c` });
  assert.ok(argv.includes("--dangerously-bypass-hook-trust"));
  assert.ok(
    argv.includes(
      `hooks.PostToolUse=[{hooks=[{type="command",command="a \\"b\\" \\\\c",timeout=10}]}]`,
    ),
  );
  assert.ok(argv.indexOf("--dangerously-bypass-hook-trust") < argv.indexOf("--"));
});

test("project runs get the hook; codex only when its CLI takes the trust bypass", () => {
  const record = { agent: "claude", casmId: "abc", project: { name: "demo" } } as never;
  assert.equal(steerHookFor("/s", record, {}), steerHookCommand("/s", "abc"));
  assert.equal(steerHookFor("/s", { ...(record as object), project: null } as never, {}), null);
  const codexRecord = { agent: "codex", casmId: "abc", project: { name: "demo" } } as never;
  assert.equal(steerHookFor("/s", codexRecord, { CASM_CODEX_STEER: "off" }), null);
  assert.ok(steerHookFor("/s", codexRecord, { CASM_CODEX_STEER: "on" }));
  assert.equal(steerHookFor("/s", codexRecord, { PATH: "/nonexistent" }), null);
});

test("the hook prints nothing when no message waits", () => {
  const box = fixture();
  try {
    const result = runHook(box, "nobody");
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "");
  } finally {
    box.cleanup();
  }
});

test("a message to a working claude thread reaches its running turn through the hook", async () => {
  const box = fixture();
  try {
    const { thread, casmId } = await working(box);
    const msg = send(box.dir, "demo", thread, "方針を変えて B を先に", box.env, human, false);
    await sweep(box.dir, box.env, "demo", hubOnce);
    const inbox = inboxOf(box.dir, casmId)!;
    assert.deepEqual(inbox.seqs, [msg.seq]);
    assert.equal(inbox.turn, 1);
    assert.match(inbox.text, /作業中のこのターン/);
    assert.match(inbox.text, /方針を変えて B を先に/);
    // Unchanged pending messages leave the inbox as it is.
    await sweep(box.dir, box.env, "demo", hubOnce);
    assert.deepEqual(inboxOf(box.dir, casmId)!.seqs, [msg.seq]);
    assert.equal(threadView(box.dir, "demo", thread).undelivered.length, 1);

    const hook = runHook(box, casmId);
    assert.equal(hook.status, 0, hook.stderr);
    const output = JSON.parse(hook.stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    assert.equal(output.hookSpecificOutput.hookEventName, "PostToolUse");
    assert.match(output.hookSpecificOutput.additionalContext, /方針を変えて B を先に/);
    assert.equal(existsSync(steerInbox(box.dir, casmId)), false);
    // A second tool call finds nothing.
    assert.equal(runHook(box, casmId).stdout, "");

    await sweep(box.dir, box.env, "demo", hubOnce);
    const delivered = readEvents(box.dir, "demo").filter(
      (e) => e.kind === "delivered" && e.thread === thread && e.steered === true,
    );
    assert.equal(delivered.length, 1);
    assert.deepEqual(delivered[0]!.seqs, [msg.seq]);
    assert.equal(delivered[0]!.turn, 1);
    const view = threadView(box.dir, "demo", thread);
    assert.equal(view.undelivered.length, 0);
    assert.equal(view.autonomousWakes, 0);
    assert.equal(view.state, "working");
    assert.deepEqual(readdirSync(steerDir(box.dir)), []);
    assert.equal(readRecord(box.dir, casmId).status, "running");
  } finally {
    box.cleanup();
  }
});

test("an inbox no hook took before the turn ended goes with the next wake instead", async () => {
  const box = fixture();
  try {
    const { thread, casmId } = await working(box);
    const msg = send(box.dir, "demo", thread, "追加の指示", box.env, human, false);
    await sweep(box.dir, box.env, "demo", hubOnce);
    assert.ok(inboxOf(box.dir, casmId));
    // The turn ends without another tool call.
    writeFileSync(join(box.root, "release"), "");
    await settle(box.dir);
    await until(() => threadView(box.dir, "demo", thread).state !== "working", 5000);
    await sweep(box.dir, box.env, "demo", hubOnce);
    assert.equal(existsSync(steerInbox(box.dir, casmId)), false);
    await settle(box.dir);
    const record = recordLookup(box.dir)(casmId)!;
    assert.match(record.prompt, /追加の指示/);
    const delivered = readEvents(box.dir, "demo").filter(
      (e) => e.kind === "delivered" && e.thread === thread,
    );
    assert.deepEqual(
      delivered.map((e) => [e.steered === true, e.seqs]),
      [[false, [msg.seq]]],
    );
  } finally {
    box.cleanup();
  }
});

for (const collected of [true, false])
  test(
    "a marked hook marks subsequent proposals without interruption, collected=" + collected,
    async () => {
      const box = fixture();
      try {
        const { thread, casmId } = await working(box);
        const msg = append(box.dir, "demo", {
          kind: "message",
          origin: "agent",
          from: "t-other",
          thread,
          text: "外から読んだ内容",
          tainted: true,
        });
        await sweep(box.dir, box.env, "demo", hubOnce);
        assert.deepEqual(inboxOf(box.dir, casmId)?.seqs, [msg.seq]);
        assert.match(runHook(box, casmId).stdout, /外から読んだ内容/);
        if (collected) await sweep(box.dir, box.env, "demo", hubOnce);
        box.setResult(
          '@casm {"kind":"memory.propose","topic":"web","op":"replace","text":"資料","why":"記録"}',
        );
        writeFileSync(join(box.root, "release"), "");
        await settle(box.dir);
        const events = readEvents(box.dir, "demo");
        assert.ok(!events.some((e) => e.kind === "thread.interrupt"));
        assert.equal(events.find((e) => e.kind === "memory.proposed")?.tainted, true);
        assert.equal(events.find((e) => e.kind === "turn.finished")?.taintSource, "inherited");
      } finally {
        box.cleanup();
      }
    },
  );

test("a read grant waits for the next launch even with a working hook", async () => {
  const box = fixture();
  try {
    const { thread, casmId } = await working(box);
    const grant = append(box.dir, "demo", {
      kind: "message",
      origin: "agent",
      from: "coord",
      thread,
      readAction: "grant",
      text: "資料を許可",
    });
    await sweep(box.dir, box.env, "demo", hubOnce);
    assert.equal(inboxOf(box.dir, casmId), null);
    assert.ok(threadView(box.dir, "demo", thread).undelivered.some((e) => e.seq === grant.seq));
  } finally {
    writeFileSync(join(box.root, "release"), "");
    await settle(box.dir);
    box.cleanup();
  }
});
