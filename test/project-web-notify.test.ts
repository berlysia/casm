import { registerRuntime, setHubSsh } from "../src/project/runtime.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { COORD, appendEvents } from "../src/project/store.ts";
import type { WebConfig } from "../src/project/web/config.ts";
import { notifyOnce, ntfySender, RATE_MS } from "../src/project/web/notify.ts";
import type { Sender } from "../src/project/web/notify.ts";
import { projectBox } from "./project-helpers.ts";

const config: WebConfig = {
  owner: "me@example.com",
  host: "hub.tail0000.ts.net",
  httpsPort: 8444,
  port: 7417,
  notify: { ntfy: "https://ntfy.example/topic" },
};
const T = "t-0123abcd";
const CASM = "00000000-0000-4000-8000-000000000001";
const created = {
  kind: "thread.created",
  origin: "human" as const,
  thread: T,
  casmId: CASM,
  handle: `codex:casm-${CASM}`,
  title:
    "ログインの不具合を直す 秘密のブリーフ本文はここには出ない、とても長い題名を四十文字で切る",
  agent: "codex",
  brief: "SECRET BRIEF",
};
const ask = {
  kind: "ask",
  origin: "agent" as const,
  thread: T,
  casmId: CASM,
  turn: 1,
  question: "SECRET QUESTION",
  options: [
    { label: "SECRET OPTION", consequence: "x" },
    { label: "no", consequence: "y" },
  ],
  recommended: 0,
};
const report = (state: string) => ({
  kind: "report",
  origin: "hub" as const,
  thread: COORD,
  about: T,
  state,
  casmId: CASM,
  turn: 1,
});

function recorder(): { sent: { body: string; click: string }[]; send: Sender } {
  const sent: { body: string; click: string }[] = [];
  return { sent, send: async (body, click) => void sent.push({ body, click }) };
}
const quiet = { wait: async () => {}, log: () => {} };

test("the first pass starts at the tail and sends nothing from the past", async () => {
  const box = projectBox();
  try {
    appendEvents(box.dir, "demo", () => [created, ask]);
    const r = recorder();
    await notifyOnce(box.dir, config, r.send, quiet);
    await notifyOnce(box.dir, config, r.send, quiet);
    assert.equal(r.sent.length, 0);
    assert.equal(statSync(join(box.dir, "web", "notify.json")).mode & 0o777, 0o600);
  } finally {
    box.cleanup();
  }
});

test("cards, review_ready, failed and coordinator replies are sent; progress and posts are not", async () => {
  const box = projectBox();
  try {
    const r = recorder();
    await notifyOnce(box.dir, config, r.send, quiet);
    appendEvents(box.dir, "demo", () => [
      created,
      { kind: "progress", origin: "agent", thread: T, casmId: CASM, turn: 1, text: "SECRET" },
      { kind: "post", origin: "agent", thread: T, casmId: CASM, turn: 1, text: "SECRET POST" },
    ]);
    await notifyOnce(box.dir, config, r.send, quiet);
    assert.equal(r.sent.length, 0);
    appendEvents(box.dir, "demo", () => [
      ask,
      report("blocked"),
      { kind: "reply", origin: "agent", thread: COORD, text: "SECRET REPLY" },
    ]);
    let clock = 0;
    await notifyOnce(box.dir, config, r.send, { ...quiet, now: () => clock });
    // The blocked report went with the card: one notice for the thread, one for the reply.
    assert.equal(r.sent.length, 2);
    assert.equal(
      r.sent[0]!.body,
      "demo: カード — ログインの不具合を直す 秘密のブリーフ本文はここには出ない、とても長い題名を四十",
    );
    assert.equal(r.sent[0]!.click, `https://hub.tail0000.ts.net:8444/#/p/demo/t/${T}`);
    assert.equal(r.sent[1]!.body, "demo: 調整役の返信 — 調整役");
    assert.equal(r.sent[1]!.click, "https://hub.tail0000.ts.net:8444/#/p/demo");
    clock += RATE_MS;
    appendEvents(box.dir, "demo", () => [report("review_ready"), report("failed")]);
    await notifyOnce(box.dir, config, r.send, { ...quiet, now: () => clock });
    assert.deepEqual(
      r.sent.slice(2).map((s) => s.body.split(" — ")[0]),
      ["demo: 確認待ち", "demo: 失敗"],
    );
    for (const { body } of r.sent) assert.doesNotMatch(body, /SECRET/);
  } finally {
    box.cleanup();
  }
});

test("the same kind on the same thread is sent at most once a minute", async () => {
  const box = projectBox();
  try {
    const r = recorder();
    let clock = 1_000_000;
    const options = { ...quiet, now: () => clock };
    await notifyOnce(box.dir, config, r.send, options);
    appendEvents(box.dir, "demo", () => [created, ask]);
    await notifyOnce(box.dir, config, r.send, options);
    appendEvents(box.dir, "demo", () => [{ ...ask, turn: 2 }]);
    clock += RATE_MS - 1;
    await notifyOnce(box.dir, config, r.send, options);
    assert.equal(r.sent.length, 1);
    appendEvents(box.dir, "demo", () => [{ ...ask, turn: 3 }]);
    clock += 1;
    await notifyOnce(box.dir, config, r.send, options);
    assert.equal(r.sent.length, 2);
  } finally {
    box.cleanup();
  }
});

test("after a restart the read position carries on and nothing is sent twice", async () => {
  const box = projectBox();
  try {
    const r = recorder();
    await notifyOnce(box.dir, config, r.send, quiet);
    appendEvents(box.dir, "demo", () => [created, ask]);
    await notifyOnce(box.dir, config, r.send, quiet);
    // A new process: the state comes from notify.json only.
    await notifyOnce(box.dir, config, r.send, { ...quiet, now: () => Date.now() + RATE_MS });
    assert.equal(r.sent.length, 1);
  } finally {
    box.cleanup();
  }
});

test("a send that keeps failing is retried 3 times, logged, and the position still moves on", async () => {
  const box = projectBox();
  try {
    let tries = 0;
    const logs: string[] = [];
    const failing: Sender = async () => {
      tries += 1;
      throw new Error("down");
    };
    const options = { wait: async () => {}, log: (line: string) => void logs.push(line) };
    await notifyOnce(box.dir, config, failing, options);
    appendEvents(box.dir, "demo", () => [created, ask]);
    await notifyOnce(box.dir, config, failing, options);
    assert.equal(tries, 3);
    assert.equal(logs.length, 1);
    const r = recorder();
    await notifyOnce(box.dir, config, r.send, { ...quiet, now: () => Date.now() + RATE_MS });
    assert.equal(r.sent.length, 0);
  } finally {
    box.cleanup();
  }
});

test("ntfySender posts the body with a Click header", async () => {
  const seen: { body: string; click: unknown }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ body: Buffer.concat(chunks).toString("utf8"), click: req.headers.click });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    await ntfySender(`http://127.0.0.1:${port}/topic`)(
      "demo: カード — t",
      "https://x/#/p/demo",
      "demo/t/card",
    );
    assert.deepEqual(seen, [{ body: "demo: カード — t", click: "https://x/#/p/demo" }]);
  } finally {
    server.close();
  }
});

test("one SSH notice per wait, including a web restart with no ledger movement", async (t) => {
  const box = projectBox();
  const finish = registerRuntime(box.dir, "hub", box.env);
  t.after(() => {
    finish();
    box.cleanup();
  });
  const r = recorder();
  const ssh = {
    locked: true,
    since: "first",
    watcher: "keys" as const,
    command: "keys ssh unlock",
    error: "private Git error",
  };
  const wait = (since: string) =>
    setHubSsh(box.dir, { state: { ...ssh, since }, operations: { demo: ["checkout"] } });
  const run = (now: number) => notifyOnce(box.dir, config, r.send, { now: () => now });
  await run(0);
  wait("first");
  await run(1);
  await run(2 * RATE_MS);
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0]!.body, /SSH 鍵の解錠/);
  assert.ok(!r.sent[0]!.body.includes("private"));
  setHubSsh(box.dir, null);
  wait("second");
  await run(3 * RATE_MS);
  assert.equal(r.sent.length, 2);
});

test("unlocking SSH does not repeat a decision hidden during the wait", async (t) => {
  const box = projectBox();
  const finish = registerRuntime(box.dir, "hub", box.env);
  t.after(() => {
    finish();
    box.cleanup();
  });
  const r = recorder();
  const run = (now: number) => notifyOnce(box.dir, config, r.send, { now: () => now });
  await run(0);
  appendEvents(box.dir, "demo", () => [
    created,
    { kind: "thread.failed", origin: "hub", thread: T },
  ]);
  await run(1);
  assert.match(r.sent[0]!.body, /停止/);
  setHubSsh(box.dir, {
    state: {
      locked: true,
      since: "first",
      watcher: "keys",
      command: "keys ssh unlock",
      error: "private",
    },
    operations: { demo: [T] },
  });
  const advance = () =>
    appendEvents(box.dir, "demo", () => [
      { kind: "post", origin: "agent", thread: T, casmId: CASM, turn: 1, text: "progress" },
    ]);
  advance();
  await run(2 * RATE_MS);
  assert.match(r.sent[1]!.body, /SSH/);
  setHubSsh(box.dir, null);
  advance();
  await run(3 * RATE_MS);
  assert.equal(r.sent.length, 2);
});
