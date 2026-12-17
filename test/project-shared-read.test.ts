import { automaticBlock, deliveryGate } from "../src/project/derive.ts";
import { pendingInputReason } from "../src/project/delivery-state.ts";
import { controlQueue, queueOperation } from "../src/project/reroute.ts";
import { projectMessages } from "../src/project/queue-view.ts";
import { threadHint } from "../src/project/render.ts";
import { threadView } from "../src/project/thread.ts";
import { threadDisplay } from "../src/project/thread-state.ts";
import assert from "node:assert/strict";
import { renameSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, linkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { check } from "../src/project/protocol.ts";
import { sharedInput, readOperation } from "../src/project/shared-read.ts";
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
const linux = { skip: process.platform !== "linux" && "Linux only" };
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
  mkdirSync(root, { mode: 0o775 });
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
function onPlatform(t: TestContext, platform: NodeJS.Platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: platform });
  t.after(() => Object.defineProperty(process, "platform", original));
}
test("other platforms refuse as unsupported even when a root is configured", (t) => {
  const { dir, configure } = start(t);
  onPlatform(t, "darwin");
  const request = () =>
    readOperation(
      dir,
      "demo",
      thread,
      { kind: "read.request", path, reason },
      readEvents(dir, "demo"),
    );
  for (const configured of [false, true]) {
    if (configured) configure("demo");
    const answer = request() as NewEvent;
    assert.equal(answer.readAction, "deny");
    assert.equal(answer.readCode, "unsupported");
    assert.match(String(answer.text), /この OS では資料の読み取り申請を使えません/);
    assert.match(
      String(answer.text),
      /shared-tmp\/<sharedReadRoot>\/.*記憶や状態ディレクトリは対象外/,
    );
    assert.doesNotMatch(String(answer.text), /project\.json|再申請/);
  }
});
test("linux without a root refuses as unconfigured and names the readable scope", (t) => {
  const { dir } = start(t);
  onPlatform(t, "linux");
  const answer = readOperation(
    dir,
    "demo",
    thread,
    { kind: "read.request", path, reason },
    readEvents(dir, "demo"),
  ) as NewEvent;
  assert.equal(answer.readCode, "unconfigured");
  assert.match(String(answer.text), /project\.json に sharedReadRoot/);
  assert.match(String(answer.text), /記憶や状態ディレクトリは対象外/);
});
test(
  "disabled by default, scoped to requester, same digest on resume, expires and revokes",
  linux,
  (t) => {
    const { dir, configure, perform, root } = start(t);
    const input = (now?: number) => sharedInput(dir, "demo", thread, now).join("");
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
  },
);
test(
  "no traversal, symlink parent or leaf, hardlink, credential path or grant after denial",
  linux,
  (t) => {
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
  },
);
test(
  "hub routes a request and gives Claude quoted data on stdin only to the next launches",
  linux,
  async (t) => {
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
  },
);

test("a changed root or a link swapped in after approval invalidates the grant", linux, (t) => {
  const { configure, perform, root, dir } = start(t);
  configure("demo");
  const grant = () => perform("read.grant", path, perform("read.request").seq);
  grant();
  configure("other");
  assert.match(sharedInput(dir, "demo", thread).join(""), /設定が変わり/);
  configure("demo");
  assert.deepEqual(sharedInput(dir, "demo", thread), []);
  grant();
  renameSync(join(root, path), join(root, "renamed"));
  symlinkSync("renamed", join(root, path));
  assert.match(sharedInput(dir, "demo", thread).join(""), /拒否/);
  assert.deepEqual(sharedInput(dir, "demo", thread), []);
});

test("approval cannot be retargeted, replayed after revocation or exceed the limit", linux, (t) => {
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

test(
  "read messages cannot move via human or coordinator controls, even in a mixed batch",
  linux,
  (t) => {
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
  },
);

test(
  "undelivered grant and denial hold delivery until consumed, approval rejects new mail but permits revocation",
  linux,
  (t) => {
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
  },
);

test("coordinator closure also ends the grant", linux, (t) => {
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
