import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { append, initProject } from "../src/project/store.ts";
import type { WebConfig } from "../src/project/web/config.ts";
import { parseLiveOutput, readLiveSnapshot } from "../src/project/web/live.ts";
import type { LiveSnapshot } from "../src/project/web/live.ts";
import { createWebHandler } from "../src/project/web/server.ts";
import { processStart, readRecord, saveRecord } from "../src/state.ts";
import { parentRecord } from "./helpers.ts";
import { needs } from "./requirements.ts";

const needsPs = await needs("ps");

const jsonl = (...events: object[]): string =>
  events.map((event) => JSON.stringify(event)).join("\n") + "\n";
const agy = (step_type: string, step_index: number, fields: object) => ({
  event: "step_update",
  step_update: { step_type, step_index, ...fields },
});
const assistant = (...content: object[]) => ({ type: "assistant", message: { content } });
const claudeText = (text: string) => assistant({ type: "text", text });
const claudeStream = (event: object) => ({ type: "stream_event", event });
const claudeDelta = (index: number, delta: object) =>
  claudeStream({ type: "content_block_delta", index, delta });
const item = (phase: string, id: string, type: string, fields: object = {}) => ({
  type: `item.${phase}`,
  item: { id, type, ...fields },
});
const opencodeTool = (status: string, input?: object) => ({
  type: "tool_use",
  part: { tool: "bash", callID: "call", state: { status, input } },
});

test("agy joins deltas, merges steps and withholds an unfinished protocol line", () => {
  const prefix = jsonl(
    agy("tool", 1, {
      state: "ACTIVE",
      tool_name: "read_file",
      tool_info: { parameters: { Path: "/tmp/a" } },
    }),
    agy("tool", 1, { state: "DONE" }),
    agy("thought", 2, { state: "ACTIVE", text_delta: "先に" }),
    agy("thinking", 2, { state: "DONE", text_delta: "確認する" }),
    agy("agent_response", 3, { text_delta: "確認中\n@ca" }),
    agy("agent_response", 3, { text_delta: 'sm {"kind":"reply","text":"返' }),
  );
  const partial = parseLiveOutput("agy", prefix);
  assert.equal(partial.text, "確認中");
  assert.deepEqual(partial.steps, [
    { id: "1", kind: "tool", label: "read_file", detail: "/tmp/a", state: "done" },
    { id: "2", kind: "thinking", label: "Thinking", detail: "先に確認する", state: "done" },
  ]);
  const completed = prefix + jsonl(agy("agent_response", 3, { text: '事"}' }));
  assert.equal(parseLiveOutput("agy", completed).text, "確認中");
  const result =
    completed +
    jsonl({ event: "result", result: { response: '@casm {"kind":"reply","text":"最終回答"}' } });
  assert.equal(parseLiveOutput("agy", result).text, "確認中");
  const plainResult = prefix + jsonl({ event: "result", result: { response: "結果" } });
  assert.equal(parseLiveOutput("agy", plainResult).text, "確認中\n\n結果");
});

test("Claude joins assistant blocks and resolves tool results by ID or the latest running tool", () => {
  const started = jsonl(
    assistant(
      { type: "thinking", thinking: "Check the source" },
      { type: "tool_use", id: "read", name: "Read", input: { file_path: "/tmp/a" } },
      { type: "tool_use", id: "run", name: "Bash", input: { command: "pwd" } },
      { type: "text", text: "Source " },
      { type: "text", text: "checked" },
    ),
  );
  assert.deepEqual(
    parseLiveOutput("claude", started).steps.map((step) => step.state),
    ["done", "running", "running"],
  );
  const completed =
    started +
    jsonl(
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "read" }, { type: "tool_result" }],
        },
      },
      claudeText('@casm {"kind":"post","text":"Found it"}'),
    );
  const parsed = parseLiveOutput("claude", completed);
  assert.equal(parsed.text, "Source checked");
  assert.deepEqual(
    parsed.steps.map(({ kind, detail, state }) => [kind, detail, state]),
    [
      ["thinking", "Check the source", "done"],
      ["tool", "/tmp/a", "done"],
      ["tool", "pwd", "done"],
    ],
  );
});

test("Claude streams text and thinking deltas and merges their completed blocks", () => {
  const partial = jsonl(
    claudeStream({ type: "message_start" }),
    claudeDelta(0, { type: "thinking_delta", thinking: "Check " }),
    claudeDelta(0, { type: "thinking_delta", thinking: "the log" }),
    claudeDelta(1, { type: "text_delta", text: "Hello " }),
    claudeDelta(1, { type: "text_delta", text: "there" }),
  );
  const live = parseLiveOutput("claude", partial);
  assert.equal(live.text, "Hello there");
  assert.equal(live.steps[0]?.detail, "Check the log");
  assert.equal(live.steps[0]?.state, "running");
  const full =
    partial +
    jsonl(assistant({ type: "thinking", thinking: "Check the log" }), claudeText("Hello there."));
  const done = parseLiveOutput("claude", full);
  assert.equal(done.text, "Hello there.");
  assert.deepEqual(
    done.steps.map((step) => step.state),
    ["done"],
  );
});

test("Codex updates cumulative messages and command, reasoning and tool items", () => {
  const started = jsonl(
    item("started", "cmd", "command_execution", { command: ["git", "status"] }),
    item("started", "reason", "reasoning", { text: "Check" }),
    item("updated", "msg", "agent_message", { text: "Work" }),
  );
  assert.equal(parseLiveOutput("codex", started).steps[0]?.state, "running");
  const completed =
    started +
    jsonl(
      item("completed", "cmd", "command_execution"),
      item("completed", "reason", "reasoning", { text: "Check changes" }),
      item("completed", "msg", "agent_message", { text: "Work complete" }),
      item("completed", "edit", "file_change", { changes: [{ path: "src/a.ts" }] }),
      item("completed", "web", "web_search", { action: { query: "docs" } }),
      item("completed", "mcp", "mcp_tool_call", {
        server: "docs",
        tool: "read",
        arguments: { path: "a" },
      }),
    );
  const parsed = parseLiveOutput("codex", completed);
  assert.equal(parsed.text, "Work complete");
  assert.deepEqual(
    parsed.steps.map(({ id, kind, detail, state }) => [id, kind, detail, state]),
    [
      ["cmd", "tool", "git status", "done"],
      ["reason", "thinking", "Check changes", "done"],
      ["edit", "tool", "src/a.ts", "done"],
      ["web", "tool", "docs", "done"],
      ["mcp", "tool", "a", "done"],
    ],
  );
});

test("OpenCode reads text and uses the tool call ID to merge its state", () => {
  const started = jsonl(opencodeTool("running", { command: "ls" }));
  assert.equal(parseLiveOutput("opencode", started).steps[0]?.state, "running");
  const done =
    started +
    jsonl(
      opencodeTool("completed"),
      { type: "reasoning", part: { id: "thought", text: "Check the output" } },
      { type: "text", part: { text: "Listed" } },
    );
  assert.deepEqual(parseLiveOutput("opencode", done), {
    text: "Listed",
    truncated: false,
    steps: [
      { id: "call", kind: "tool", label: "bash", detail: "ls", state: "done" },
      {
        id: "thought",
        kind: "thinking",
        label: "Thinking",
        detail: "Check the output",
        state: "done",
      },
    ],
  });
});

test("live text omits protocol internals, malformed JSONL and control characters", () => {
  const raw =
    "not json\nnull\n" +
    jsonl(
      claudeText(
        'hello\x00\u202e\n @casm {"kind":"thread.new","brief":"private"}\u2028' +
          '@casm {"kind":"progress","items":[]}\n@casm {"kind":"post","text":"safe\\t text"}\n@cas',
      ),
    ) +
    '{"type":"assistant"';
  assert.equal(parseLiveOutput("claude", raw).text, "hello");
  for (const marker of ["@casm", "@pedum", "@ped", " @pedum {}"])
    assert.equal(parseLiveOutput("claude", jsonl(claudeText("   \n" + marker))).text, "");
});

test("the parser keeps the latest 200 steps, 120-character tool summaries and a UTF-8 text tail", () => {
  const parsed = parseLiveOutput(
    "codex",
    jsonl(
      ...Array.from({ length: 201 }, (_, index) =>
        item("completed", String(index), "command_execution", { command: "字".repeat(200) }),
      ),
      item("completed", "msg", "agent_message", { text: "古".repeat(32_768) + "new" }),
    ),
  );
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.steps.length, 200);
  assert.equal(parsed.steps[0]?.id, "1");
  assert.equal(parsed.steps.at(-1)?.detail, "字".repeat(120));
  assert.equal(parsed.text, "古".repeat(21_844) + "new");
  assert.ok(Buffer.byteLength(parsed.text) <= 64 * 1024);
});

const thread = "t-0123abcd";
const config: WebConfig = {
  owner: "me@example.com",
  host: "hub.tail0000.ts.net",
  httpsPort: 443,
  port: 0,
  notify: { ntfy: null },
};

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "casm-web-live-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "state");
  const repo = join(root, "repo");
  mkdirSync(repo);
  initProject(dir, { name: "demo", repo });
  return dir;
}

function runningWorker(dir: string) {
  const handle = parentRecord(dir, null);
  const worker = readRecord(dir, handle.slice("claude:casm-".length));
  worker.status = "running";
  worker.finishedAt = null;
  worker.pid = process.pid;
  worker.processStart = processStart(process.pid);
  worker.outputFile = join(dir, `${worker.casmId}.stdout`);
  saveRecord(dir, worker);
  append(dir, "demo", {
    kind: "thread.created",
    origin: "human",
    thread,
    handle,
    title: "Test worker",
    agent: worker.agent,
    casmId: worker.casmId,
    mode: "read-only",
    role: "thread",
  });
  return worker;
}

test(
  "readLiveSnapshot bounds stdout reads and ignores unsafe permissions and symlinks",
  needsPs,
  (t) => {
    const dir = project(t);
    const worker = runningWorker(dir);
    const snapshot = () => readLiveSnapshot(dir, "demo", thread);
    assert.deepEqual(snapshot(), {
      running: true,
      agent: "claude",
      startedAt: worker.turnStartedAt,
      lastOutputAt: null,
      text: "",
      steps: [],
      truncated: false,
    });
    writeFileSync(
      worker.outputFile,
      jsonl(claudeText("old")) + "x".repeat(256 * 1024) + "\n" + jsonl(claudeText("tail")),
      { mode: 0o600 },
    );
    assert.equal(snapshot().text, "tail");
    assert.equal(snapshot().truncated, true);
    chmodSync(worker.outputFile, 0o644);
    assert.equal(snapshot().text, "");
    const target = join(dir, "other.stdout");
    writeFileSync(target, jsonl(claudeText("private")), { mode: 0o600 });
    rmSync(worker.outputFile);
    symlinkSync(target, worker.outputFile);
    assert.equal(snapshot().text, "");
  },
);

// Use the HTTP parser and ServerResponse without binding a port.
async function connect(
  t: TestContext,
  dir: string,
  id: string,
  login?: string,
): Promise<IncomingMessage> {
  const server = createServer(await createWebHandler(dir, config));
  const requestBytes = new PassThrough();
  const responseBytes = new PassThrough();
  const client = Duplex.from({ readable: responseBytes, writable: requestBytes });
  const peer = Duplex.from({ readable: requestBytes, writable: responseBytes });
  server.emit("connection", peer);
  t.after(() => {
    client.destroy();
    peer.destroy();
  });
  return new Promise((resolve, reject) => {
    const req = request(
      {
        createConnection: () => client,
        path: `/api/p/demo/threads/${id}/live`,
        headers: {
          host: config.host,
          connection: "close",
          ...(login && { "tailscale-user-login": login }),
        },
      },
      resolve,
    );
    req.on("error", reject);
    req.end();
  });
}

async function* frames(response: IncomingMessage) {
  response.setEncoding("utf8");
  let buffer = "";
  for await (const chunk of response) {
    buffer += String(chunk);
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const [event, data] = frame.split("\n");
      assert.ok(event !== undefined && event.startsWith("event: "));
      assert.ok(data !== undefined && data.startsWith("data: "));
      yield { event: event.slice(7), data: JSON.parse(data.slice(6)) as unknown };
    }
  }
  assert.equal(buffer, "");
}

async function nextLive(events: ReturnType<typeof frames>): Promise<LiveSnapshot> {
  const frame = (await events.next()).value;
  assert.equal(frame?.event, "live");
  return frame.data as LiveSnapshot;
}

test(
  "live SSE requires authorization and immediately closes an idle coordinator stream",
  { timeout: 5000 },
  async (t) => {
    const dir = project(t);
    const forbidden = await connect(t, dir, "coord");
    assert.equal(forbidden.statusCode, 403);
    forbidden.resume();
    const response = await connect(t, dir, "coord", config.owner);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["content-type"], "text/event-stream");
    const events = frames(response);
    assert.deepEqual(await nextLive(events), {
      running: false,
      agent: null,
      startedAt: null,
      lastOutputAt: null,
      steps: [],
      text: "",
      truncated: false,
    });
    assert.deepEqual((await events.next()).value, { event: "done", data: {} });
    assert.equal((await events.next()).done, true);
  },
);

test(
  "live SSE pushes stdout changes before the worker ends and clears output at completion",
  { ...needsPs, timeout: 5000 },
  async (t) => {
    const dir = project(t);
    const worker = runningWorker(dir);
    const response = await connect(t, dir, thread, config.owner);
    const events = frames(response);
    const initial = await nextLive(events);
    assert.equal(initial.running, true);
    assert.equal(initial.text, "");
    writeFileSync(worker.outputFile, jsonl(claudeText("First")), { mode: 0o600 });
    assert.equal((await nextLive(events)).text, "First");
    const later = new Date(Date.now() + 1000);
    utimesSync(worker.outputFile, later, later);
    assert.equal((await nextLive(events)).text, "First");
    appendFileSync(worker.outputFile, jsonl(claudeText("Second")));
    const updated = await nextLive(events);
    assert.equal(updated.running, true);
    assert.equal(updated.text, "First\n\nSecond");
    saveRecord(dir, { ...worker, status: "done", finishedAt: later.toISOString() });
    const final = await nextLive(events);
    assert.equal(final.running, false);
    assert.deepEqual(final.steps, []);
    assert.equal(final.text, "");
    assert.deepEqual((await events.next()).value, { event: "done", data: {} });
    assert.equal((await events.next()).done, true);
  },
);
