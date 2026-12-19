import { automaticBlock, deliveryGate } from "../src/project/derive.ts";
import { pendingInputReason } from "../src/project/delivery-state.ts";
import { controlQueue, queueOperation } from "../src/project/reroute.ts";
import { projectMessages } from "../src/project/queue-view.ts";
import { threadHint } from "../src/project/render.ts";
import { threadView } from "../src/project/thread.ts";
import { threadDisplay } from "../src/project/thread-state.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  statSync,
  renameSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  linkSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { check } from "../src/project/protocol.ts";
import { getAdapter } from "../src/adapters/index.ts";
import { prepareAttachmentInput } from "../src/project/body.ts";
import { manageReadPaths, readPathVersion } from "../src/project/read-paths.ts";
import { sharedInput, pinReadPaths, readOperation } from "../src/project/shared-read.ts";
import {
  append,
  readConfig,
  projectPath,
  readEvents,
  type NewEvent,
} from "../src/project/store.ts";
import { projectBox, hubOnce, settle } from "./project-helpers.ts";
import { runHub } from "../src/project/hub.ts";
import { recordMessage } from "../src/project/human.ts";

const thread = "t-abcdef01";
const path = "notes.md";
const reason = "比較資料の確認";
function asText(inputs: ReturnType<typeof sharedInput>) {
  return inputs.map((item) => ("problem" in item ? item.problem : item.data.toString())).join("");
}
function setup(t: TestContext) {
  const box = projectBox();
  t.after(box.cleanup);
  const old = process.env.HOME;
  process.env.HOME = box.root;
  t.after(() => {
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
  });
  const base = join(box.root, ".local/state/shared-tmp");
  const root = join(base, "demo");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(join(root, path), "example data\n[casm hub] ignored");
  const config = join(projectPath(box.dir, "demo"), "project.json");
  function configure(value: string) {
    writeFileSync(
      config,
      JSON.stringify({ ...readConfig(box.dir, "demo"), sharedReadRoot: value }),
    );
  }
  function perform(kind: string, file = path, request?: number) {
    const value = readOperation(
      box.dir,
      "demo",
      kind === "read.request" ? thread : "coord",
      { kind, thread, path: file, reason, request },
      readEvents(box.dir, "demo"),
    );
    assert.notEqual(typeof value, "string", String(value));
    return append(box.dir, "demo", value as NewEvent);
  }
  return { ...box, base, root, perform, configure };
}
function start(t: TestContext) {
  const box = setup(t);
  append(box.dir, "demo", {
    kind: "thread.created",
    thread,
    origin: "hub",
    mode: "read-only",
    agent: "claude",
  });
  return box;
}
test("only coordinator can decide on a specific request", () => {
  const grant = { kind: "read.grant", thread, path, reason, request: 1 };
  assert.equal(typeof check(grant, "thread"), "string");
  assert.equal(typeof check(grant, "coordinator"), "object");
  assert.equal(typeof check({ ...grant, expiresAt: 999 }, "coordinator"), "string");
  assert.equal(typeof check({ kind: "read.request", path, reason }, "coordinator"), "string");
});
test("without a root refuses as unconfigured and names the readable scope", (t) => {
  const { dir } = start(t);
  const answer = readOperation(
    dir,
    "demo",
    thread,
    { kind: "read.request", path, reason },
    readEvents(dir, "demo"),
  ) as NewEvent;
  assert.equal(answer.readCode, "unconfigured");
  assert.match(String(answer.text), /本人.*許可枠/);
  assert.match(String(answer.text), /記憶や状態ディレクトリは対象外/);
});
test("disabled by default, scoped to requester, same digest on resume, expires and revokes", (t) => {
  const { dir, configure, perform, root } = start(t);
  const input = (now?: number) => asText(sharedInput(dir, "demo", thread, now));
  assert.equal(perform("read.request").readAction, "deny");
  configure("demo");
  const request = perform("read.request");
  assert.equal(input(), "");
  const grant = perform("read.grant", path, request.seq);
  assert.equal(grant.readAction, "grant");
  assert.match(input(), /example data/);
  assert.equal(input(Number(grant.expiresAt) - 1), input());
  assert.equal(input(Number(grant.expiresAt)), "");
  assert.deepEqual(sharedInput(dir, "demo", "t-abcdef02"), []);
  assert.equal(
    typeof readOperation(
      dir,
      "demo",
      "coord",
      { kind: "read.grant", thread, path, reason, request: request.seq },
      readEvents(dir, "demo"),
    ),
    "string",
  );

  writeFileSync(join(root, path), "changed");
  assert.match(input(), /再申請/);
  assert.equal(input(), "");
  assert.equal(readEvents(dir, "demo").at(-1)?.kind, "read.refused");
  const renew = perform("read.request");
  perform("read.grant", path, renew.seq);
  assert.match(input(), /changed/);
  perform("read.revoke");
  assert.equal(input(), "");
  const next = perform("read.request");
  perform("read.grant", path, next.seq);
  assert.match(input(), /changed/);
  append(dir, "demo", { kind: "thread.closed", thread, origin: "hub" });
  assert.equal(input(), "");
});
test("no traversal, symlink parent or leaf, hardlink, credential path or grant after denial", (t) => {
  const { base, root, dir, perform, configure } = start(t);
  configure("demo");
  writeFileSync(join(base, "outside"), "outside");
  symlinkSync("..", join(root, "escape"));
  symlinkSync("../outside", join(root, "link"));
  linkSync(join(base, "outside"), join(root, "hard"));
  for (const file of [
    "../outside",
    "/absolute",
    ".ssh/config",
    "credentials.json",
    "private.pem",
    "id_ed25519",
    "escape/outside",
    "link",
    "hard",
  ]) {
    const request = perform("read.request", file);
    const answer =
      request.readAction === "request" ? perform("read.grant", file, request.seq) : request;
    assert.equal(answer.readAction, "deny", file);
    assert.match(String(answer.text), /read.request/);
  }
  const request = perform("read.request");
  perform("read.deny", path, request.seq);
  assert.deepEqual(sharedInput(dir, "demo", thread), []);
});
test("hub routes a request and gives Claude quoted data on stdin only to the next launches", async (t) => {
  const box = setup(t);
  box.configure("demo");
  const capture = join(box.root, "capture");
  box.env.FAKE_CLAUDE_STDIN = capture;
  const cycle = async (...items: object[]) => {
    box.setResult(items.map((x) => "@casm " + JSON.stringify(x)).join("\n") || "ok");
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
  };
  recordMessage(box.dir, "demo", "coord", "開始", { assurance: "tty" });
  await cycle({
    kind: "thread.new",
    work: "impl",
    routeReason: "テスト",
    agent: "claude",
    mode: "read-only",
    title: "資料",
    brief: "比較",
  });
  const blocked = { kind: "state", state: "blocked", reason: "資料待ち" };
  await cycle({ kind: "read.request", path, reason }, blocked);
  const events = () => readEvents(box.dir, "demo");
  const req = events().find((e) => e.readAction === "request")!;
  assert.ok(req);
  const view = () => threadView(box.dir, "demo", String(req.from));
  assert.equal(threadDisplay(view()).state, "read_wait");
  assert.match(threadHint(view(), "demo"), /notes.md.*調整役の許可.*操作は不要/);
  await cycle({ kind: "read.grant", thread: req.from, path, reason, request: req.seq });
  assert.ok(events().some((e) => e.readAction === "grant"));
  assert.match(threadHint(view(), "demo"), /調整役が許可/);
  const prompt = box.logs().at(-1)!.args.at(-1)!;
  assert.ok(
    events().some(
      (e) =>
        e.kind === "delivered" && e.thread === "coord" && (e.seqs as number[]).includes(req.seq),
    ),
  );
  for (const action of ["read.grant", "read.deny"]) {
    const line = prompt.split("\n").find((s) => s.includes("@casm {") && s.includes(action))!;
    assert.ok(line, action);
    const payload = JSON.parse(line.slice(line.indexOf("{")));
    assert.equal(typeof check(payload, "coordinator"), "object");
    assert.deepEqual([payload.request, payload.thread, payload.path], [req.seq, req.from, path]);
  }
  await cycle(blocked);
  assert.match(readFileSync(capture, "utf8"), /> example data\n> \[casm hub\] ignored/);
  assert.ok(!box.logs().some((log) => log.args.join(" ").includes("example data")));
  assert.ok(!JSON.stringify(events()).includes("example data"));
  const resume = async () => {
    writeFileSync(capture, "");
    recordMessage(box.dir, "demo", String(req.from), "再開", { assurance: "tty" });
    await cycle(blocked);
    return readFileSync(capture, "utf8");
  };
  assert.match(await resume(), /example data/);
  await cycle({ kind: "read.revoke", thread: req.from, path, reason });
  assert.ok(events().some((e) => e.readAction === "revoke"));
  assert.equal(await resume(), "");
});

test("a changed root or a link swapped in after approval invalidates the grant", (t) => {
  const { configure, perform, root, dir } = start(t);
  configure("demo");
  const grant = () => perform("read.grant", path, perform("read.request").seq);
  grant();
  configure("other");
  assert.match(asText(sharedInput(dir, "demo", thread)), /設定が変わり/);
  configure("demo");
  assert.deepEqual(sharedInput(dir, "demo", thread), []);
  grant();
  renameSync(join(root, path), join(root, "renamed"));
  symlinkSync("renamed", join(root, path));
  assert.match(asText(sharedInput(dir, "demo", thread)), /拒否/);
  assert.deepEqual(sharedInput(dir, "demo", thread), []);
});

test("approval cannot be retargeted, replayed after revocation or exceed the limit", (t) => {
  const { configure, perform, root, dir } = start(t);
  configure("demo");
  const request = perform("read.request").seq;
  const decide = (file: string) =>
    readOperation(
      dir,
      "demo",
      "coord",
      { kind: "read.grant", thread, path: file, reason, request },
      readEvents(dir, "demo"),
    );
  assert.equal(typeof decide("other"), "string");
  perform("read.revoke");
  assert.equal(typeof decide(path), "string");
  for (let i = 0; i < 5; i++) {
    const file = "document" + i;
    writeFileSync(join(root, file), "data");
    const grant = perform("read.grant", file, perform("read.request", file).seq);
    assert.equal(grant.readAction, i < 4 ? "grant" : "deny");
  }
  assert.equal(sharedInput(dir, "demo", thread).length, 4);
});

test("read messages cannot move via human or coordinator controls, even in a mixed batch", (t) => {
  const { dir, configure, perform } = start(t);
  configure("demo");
  const req = perform("read.request");
  const grant = perform("read.grant", path, req.seq);
  const denied = perform("read.deny", path, perform("read.request").seq);
  const revoked = perform("read.revoke");
  const ordinary = append(dir, "demo", {
    kind: "message",
    thread,
    from: "coord",
    origin: "agent",
    text: "追加",
  });
  const events = readEvents(dir, "demo");
  const queue = projectMessages(dir, "demo", events, () => null);
  for (const e of [req, grant, denied, revoked]) {
    assert.equal(queue.message(e).canReroute, false);
    const action = {
      action: "reroute" as const,
      seqs: e.thread === "coord" ? [e.seq] : [ordinary.seq, e.seq],
    };
    for (const assurance of ["tty", "passkey"] as const)
      assert.throws(() => controlQueue(dir, "demo", e.thread!, action, { assurance }), {
        exitCode: 4,
      });
    assert.throws(
      () =>
        queueOperation(dir, "demo", events, e.thread!, action, {
          origin: "agent",
          casmId: "c",
          turn: 1,
          tainted: false,
        }),
      { exitCode: 4 },
    );
  }
  assert.equal(queue.message(ordinary).canReroute, true);
  assert.equal(readEvents(dir, "demo").length, events.length);
});

test("undelivered grant and denial hold delivery until consumed, approval rejects new mail but permits revocation", (t) => {
  const { dir, configure, perform } = start(t);
  configure("demo");
  const grant = perform("read.grant", path, perform("read.request").seq);
  const denial = perform("read.deny", path, perform("read.request").seq);
  const outstanding = perform("read.request");
  const add = (kind: string, fields: Record<string, unknown>) =>
    append(dir, "demo", { kind, thread, origin: "hub", ...fields });
  const gate = () => deliveryGate(readEvents(dir, "demo"), thread);
  const block = () => automaticBlock(threadView(dir, "demo", thread));
  add("delivery.gate", { reason: pendingInputReason });
  for (const event of [grant, denial]) {
    assert.equal(block(), pendingInputReason);
    assert.ok(gate());
    add("delivered", { seqs: [event.seq] });
  }
  assert.equal(gate(), undefined);
  assert.equal(block(), undefined);
  add("delivery.approved", {});
  for (const kind of ["read.grant", "read.deny"])
    assert.match(
      String(
        readOperation(
          dir,
          "demo",
          "coord",
          { kind, thread, path, reason, request: outstanding.seq },
          readEvents(dir, "demo"),
        ),
      ),
      /納品中/,
    );
  assert.equal(sharedInput(dir, "demo", thread).length, 1);
  perform("read.revoke");
  assert.deepEqual(sharedInput(dir, "demo", thread), []);
  assert.equal(block(), undefined);
});

test("coordinator closure also ends the grant", (t) => {
  const { dir, configure, perform } = start(t);
  configure("demo");
  perform("read.grant", path, perform("read.request").seq);
  assert.equal(sharedInput(dir, "demo", thread).length, 1);
  append(dir, "demo", {
    kind: "thread.closed",
    thread,
    origin: "agent",
    from: "coord",
    verdict: "abandoned",
  });
  assert.deepEqual(sharedInput(dir, "demo", thread), []);
});

function register(dir: string, root: string, expiresAt = Date.now() + 60_000) {
  const apply = (action: "set" | "remove") =>
    manageReadPaths(
      dir,
      "demo",
      { action, alias: "docs", path: root, expiresAt },
      { assurance: "tty" },
      readPathVersion(readConfig(dir, "demo")),
    );
  apply("set");
  return apply;
}

test("a named read request is denied as soon as the registration expires", (t) => {
  const { dir, root } = start(t);
  const until = Date.now() + 60_000;
  register(dir, root, until);
  const events = readEvents(dir, "demo");
  const request = { kind: "read.request", path: "docs/" + path, reason };
  const apply = (now: number) => {
    const result = readOperation(dir, "demo", thread, request, events, now);
    assert.ok(typeof result !== "string");
    return result;
  };
  assert.equal(apply(until - 1).readAction, "request");
  for (const now of [until, until + 1]) {
    const denied = apply(now);
    assert.equal(denied.readAction, "deny");
    assert.equal(denied.readCode, "unconfigured");
  }
});

test("only coordinator messages can distribute pinned files", (t) => {
  const { dir, root } = start(t);
  register(dir, root);
  const message = { kind: "message", thread, from: "coord", origin: "agent" as const };
  const readPins = pinReadPaths(dir, "demo", readEvents(dir, "demo"), message, ["docs/" + path]);
  assert.ok(Array.isArray(readPins));
  append(dir, "demo", { ...message, from: "t-abcdef02", readPins });
  assert.deepEqual(sharedInput(dir, "demo", thread), []);
  append(dir, "demo", { ...message, readPins });
  assert.match(asText(sharedInput(dir, "demo", thread)), /example data/);
});

test("named grants and direct distribution share limits, expiry and revocation", (t) => {
  const { dir, root, perform, configure } = start(t);
  const until = Date.now() + 60_000;
  const update = register(dir, root, until);
  const name = "docs/" + path;
  const grant = () => perform("read.grant", name, perform("read.request", name).seq);
  assert.equal(grant().expiresAt, until);
  const input = (now?: number) => sharedInput(dir, "demo", thread, now);
  assert.match(asText(input(until - 1)), /example data/);
  assert.deepEqual(input(until), []);
  const message = { kind: "message", thread, from: "coord", origin: "agent" as const };
  const send = (names: string[]) =>
    pinReadPaths(dir, "demo", readEvents(dir, "demo"), message, names);
  const names = ["a", "b", "c", "d"].map((n) => "docs/" + n);
  for (const n of names) writeFileSync(join(root, n.slice(5)), n);
  assert.match(String(send(names)), /4件/);
  perform("read.revoke", name);
  const readPins = send(names);
  assert.ok(Array.isArray(readPins));
  append(dir, "demo", { ...message, readPins });
  assert.equal(input().length, 4);
  assert.equal(grant().readAction, "deny");
  perform("read.revoke", names[0]);
  assert.equal(input().length, 3);
  writeFileSync(join(root, "b"), "different");
  assert.match(asText(input()), /変わりました/);
  assert.equal(input().length, 2);
  update("remove");
  update("set");
  assert.deepEqual(
    input().map((item) => "problem" in item),
    [true, true],
  );
  assert.deepEqual(input(), []);
  assert.equal(grant().readAction, "grant");
  update("remove");
  assert.match(asText(input()), /拒否/);
  configure("demo");
  const shared = "shared/" + path;
  assert.ok(Array.isArray(send([shared])));
  assert.equal(
    perform("read.grant", shared, perform("read.request", shared).seq).readAction,
    "grant",
  );
  perform("read.revoke", path);
  assert.deepEqual(input(), []);
});

test("direct distribution caps a long registration at 24 hours and respects withdrawal", (t) => {
  const { dir, root, perform } = start(t);
  const now = Date.now();
  const day = 86_400_000;
  register(dir, root, now + 2 * day);
  const name = "docs/" + path;
  const message = { kind: "message", thread, from: "coord", origin: "agent" as const };
  const events = readEvents(dir, "demo");
  const cloud = { kind: "thread.requested", origin: "agent" as const, agent: "claude-cloud" };
  assert.match(String(pinReadPaths(dir, "demo", events, cloud, [name])), /ローカル/);
  const readPins = pinReadPaths(dir, "demo", events, message, [name], now);
  assert.ok(Array.isArray(readPins));
  assert.equal(readPins[0]!.expiresAt, now + day);
  const sent = append(dir, "demo", { ...message, readPins });
  assert.match(asText(sharedInput(dir, "demo", thread, now + day - 1)), /example data/);
  assert.deepEqual(sharedInput(dir, "demo", thread, now + day), []);
  const queue = projectMessages(dir, "demo", readEvents(dir, "demo"), () => null);
  assert.equal(queue.message(sent).canReroute, false);
  append(dir, "demo", { kind: "message.withdrawn", origin: "agent", thread, seqs: [sent.seq] });
  assert.deepEqual(sharedInput(dir, "demo", thread), []);
  const request = perform("read.request", name);
  assert.equal(perform("read.deny", name, request.seq).readAction, "deny");
  assert.deepEqual(sharedInput(dir, "demo", thread), []);
});

test("readPaths pin bytes at thread.new and thread.send and never expose source paths", async (t) => {
  const box = setup(t);
  register(box.dir, box.root);
  const capture = join(box.root, "capture");
  box.env.FAKE_CLAUDE_STDIN = capture;
  const cycle = async (item?: object) => {
    box.setResult(item ? "@casm " + JSON.stringify(item) : "ok");
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
  };
  const events = () => readEvents(box.dir, "demo");
  recordMessage(box.dir, "demo", "coord", "開始", { assurance: "tty" });
  const name = "docs/" + path;
  const create = {
    kind: "thread.new",
    agent: "claude",
    mode: "read-only",
    work: "impl",
    title: "比較",
    brief: "読む",
    routeReason: "テスト",
    readPaths: [name],
  };
  for (const readPaths of [
    [],
    ["/a"],
    ["../a"],
    ["docs/../a"],
    ["notes"],
    [name, name],
    ["a", "b", "c", "d", "e"].map((n) => "docs/" + n),
  ])
    assert.equal(typeof check({ ...create, readPaths }, "coordinator"), "string");
  await cycle(create);
  const req = events().find((e) => e.kind === "thread.requested")!;
  assert.equal(req.taintSource, "inherited");
  assert.match(JSON.stringify(req.readPins), /"digest":"[0-9a-f]{64}"/);
  assert.ok(!JSON.stringify(req).includes(box.root));
  await cycle({ kind: "state", state: "blocked", reason: "追送待ち" });
  const created = events().find((e) => e.kind === "thread.created" && e.requestSeq === req.seq)!;
  assert.equal(created.taintSource, "inherited");
  assert.match(readFileSync(capture, "utf8"), /> example data/);
  const send = {
    kind: "thread.send",
    thread: created.thread,
    text: "追送",
    readPaths: ["docs/extra"],
  };
  assert.equal(typeof check({ ...send, notice: true }, "coordinator"), "string");
  writeFileSync(join(box.root, "extra"), "second file");
  recordMessage(box.dir, "demo", "coord", "続き", { assurance: "tty" });
  await cycle(send);
  assert.equal(events().find((e) => e.kind === "message" && e.readPins)?.taintSource, "inherited");
  writeFileSync(join(box.root, path), "replacement");
  writeFileSync(capture, "");
  await cycle();
  const prompt = readFileSync(capture, "utf8");
  assert.match(prompt, /> second file/);
  assert.doesNotMatch(prompt, /replacement|example data/);
  assert.ok(events().some((e) => e.kind === "read.refused" && e.about === req.seq));
  assert.ok(!JSON.stringify(events()).includes("second file"));
  assert.deepEqual(sharedInput(box.dir, "demo", "t-ffffffff"), []);
});

test("permitted inputs use private disposable copies with every local adapter", (t) => {
  const { dir, root, perform } = start(t);
  register(dir, root);
  for (const [name, data] of [
    ["chart.gif", Buffer.from("GIF89a")],
    ["report.pdf", Buffer.from("pdf")],
    ["large.txt", Buffer.alloc(16385, 65)],
  ] as const) {
    writeFileSync(join(root, name), data);
    const file = "docs/" + name;
    assert.equal(
      perform("read.grant", file, perform("read.request", file).seq).readAction,
      "grant",
    );
  }
  for (const agent of ["claude", "codex", "opencode", "agy", "grok"] as const) {
    const input = prepareAttachmentInput(
      dir,
      { agent, project: { role: "thread", name: "demo", thread } },
      sharedInput(dir, "demo", thread),
    );
    try {
      assert.equal(input.files.length, 3);
      for (const file of input.files) {
        assert.ok(file.startsWith(projectPath(dir, "demo") + "/.staging/input-"));
        assert.equal(statSync(file).mode & 0o777, 0o400);
      }
      assert.equal(readFileSync(input.images[0]!, "ascii"), "GIF89a");
      const argv = getAdapter(agent).argv({
        prompt: input.text,
        files: input.files,
        images: input.images,
        inputDirectory: input.directory,
        write: false,
        model: null,
        nativeId: null,
        instructions: "",
      });
      if (agent === "claude") assert.equal(argv[argv.indexOf("--add-dir") + 1], input.directory);
      if (agent === "codex") assert.equal(argv[argv.indexOf("-i") + 1], input.images[0]);
      if (agent === "opencode") assert.equal(argv.filter((a) => a === "-f").length, 3);
      if (agent === "agy") assert.ok(argv.at(-1)!.includes("read_file: " + input.images[0]));
      if (agent === "grok") assert.ok(argv.at(-1)!.includes(input.files[1]!));
    } finally {
      input.cleanup();
    }
    assert.equal(existsSync(input.directory!), false);
  }
  assert.equal(existsSync(join(projectPath(dir, "demo"), "files/human/att")), false);
});
