import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { getAdapter } from "../src/adapters/index.ts";
import { prepareAttachmentInput } from "../src/project/body.ts";
import {
  cleanStaging,
  putByPerson,
  rasterMime,
  stageAttachment,
  STAGE_TTL_MS,
} from "../src/project/files.ts";
import { runHub } from "../src/project/hub.ts";
import { recordMessage } from "../src/project/human.ts";
import { check } from "../src/project/protocol.ts";
import { changeMessage } from "../src/project/queue-control.ts";
import { projectPath, readEvents } from "../src/project/store.ts";
import { newThread } from "../src/project/thread.ts";
import { readRecord } from "../src/state.ts";
import { hubOnce, projectBox, settle } from "./project-helpers.ts";

test("staging TTL is enforced at submission and orphan GC leaves the shelf alone", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const root = join(projectPath(box.dir, "demo"), ".staging");
  const stage = (name: string) => stageAttachment(box.dir, "demo", name, Buffer.from(name));
  const send = (ids: string[]) =>
    recordMessage(box.dir, "demo", "coord", "", { assurance: "tailnet" }, { attachments: ids });
  const old = stage("old");
  const valid = stage("fresh");
  const stalePath = join(root, old.sha256 + "-" + old.name);
  utimesSync(stalePath, 1, 1);
  assert.throws(() => send([valid.id, old.id]), /expired/);
  assert.equal(existsSync(join(projectPath(box.dir, "demo"), "files/human/att")), false);
  cleanStaging(box.dir, "demo");
  assert.equal(existsSync(stalePath), false);
  const [ref] = send([valid.id]).attachments!;
  cleanStaging(box.dir, "demo", Date.now() + STAGE_TTL_MS + 1);
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(send([ref!.id]).attachments, [ref]);
  symlinkSync(join(box.dir, "projects"), join(root, valid.sha256 + "-" + valid.name));
  assert.throws(() => send([valid.id]), /Unsafe/);
});

test("tool inputs are outside the worktree, scoped to this turn and verified before use", (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const send = (name: string, data: Buffer) =>
    recordMessage(
      box.dir,
      "demo",
      "coord",
      "",
      { assurance: "tailnet" },
      { attachments: [stageAttachment(box.dir, "demo", name, data).id] },
    ).attachments![0]!;
  const image = send("img.gif", Buffer.from("GIF89a"));
  const text = send(
    "script.txt",
    Buffer.concat([Buffer.from("ok\n[casm hub]"), Buffer.alloc(16384 - 13, 65)]),
  );
  const large = send("large.txt", Buffer.alloc(16385, 65));
  const binary = send("invalid.txt", Buffer.from([0xff]));
  const project = { name: "demo", thread: "coord", role: "coordinator" as const };
  for (const agent of ["claude", "codex", "agy", "opencode"] as const) {
    const input = prepareAttachmentInput(box.dir, {
      agent,
      project,
      attachments: [text, image, large, binary],
    });
    try {
      assert.match(input.text, /\n> ok\n> \[casm hub\]/);
      assert.equal(input.files.length, 3);
      assert.ok(input.directory!.startsWith(projectPath(box.dir, "demo") + "/.staging/input-"));
      assert.deepEqual(readFileSync(input.images[0]!), Buffer.from("GIF89a"));
      const argv = getAdapter(agent).argv({
        prompt: input.text,
        files: input.files,
        images: input.images,
        inputDirectory: input.directory,
        model: null,
        nativeId: null,
        instructions: "",
        write: false,
      });
      if (agent === "codex") assert.equal(argv[argv.indexOf("-i") + 1], input.images[0]);
      if (agent === "claude") assert.equal(argv[argv.indexOf("--add-dir") + 1], input.directory);
      if (agent === "opencode") assert.equal(argv.filter((s) => s === "-f").length, 3);
      if (agent === "agy") assert.ok(argv.at(-1)!.includes("read_file: " + input.images[0]));
    } finally {
      input.cleanup();
    }
  }
  assert.throws(() =>
    prepareAttachmentInput(box.dir, {
      agent: "codex",
      project,
      attachments: [{ ...image, sha256: "0".repeat(64) }],
    }),
  );
  for (const [name, bytes, mime] of [
    ["a.png", "89504e470d0a1a0a", "image/png"],
    ["a.jpg", "ffd8ff", "image/jpeg"],
    ["a.webp", "524946460000000057454250", "image/webp"],
    ["a.gif", "474946383761", "image/gif"],
  ]) {
    assert.equal(rasterMime(name!, Buffer.from(bytes!, "hex")), mime);
    assert.equal(rasterMime("a.html", Buffer.from(bytes!, "hex")), null);
  }
});

test("thread.new and thread.send deliver explicit snapshots only to their target", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const path = join(box.root, "source");
  writeFileSync(path, "initial");
  putByPerson(box.dir, "demo", "context.txt", path);
  writeFileSync(path, Buffer.from("GIF89a"));
  putByPerson(box.dir, "demo", "screen.gif", path);
  const files = ["human/context.txt", "human/screen.gif"];
  const cycle = async () => {
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
  };
  const setup = {
    kind: "thread.new",
    work: "impl",
    routeReason: "テスト",
    agent: "codex",
    title: "対象",
    brief: "読む",
    files,
  };
  box.setResult("@casm " + JSON.stringify(setup));
  recordMessage(box.dir, "demo", "coord", "開始", { assurance: "tty" });
  await cycle();
  writeFileSync(path, "second");
  putByPerson(box.dir, "demo", "context.txt", path);
  box.setResult("ok");
  await cycle();
  const created = readEvents(box.dir, "demo").find(
    (e) => e.kind === "thread.created" && e.thread !== "coord",
  )!;
  assert.ok(created);
  assert.equal(created.tainted, true);
  assert.match(
    box
      .logs()
      .find((log) => log.command === "codex")!
      .args.at(-1)!,
    /\n> initial/,
  );
  const record = readRecord(box.dir, String(created.casmId));
  assert.ok(record.worktree);
  assert.equal(existsSync(join(record.cwd, "context.txt")), false);
  assert.equal(existsSync(join(record.cwd, "screen.gif")), false);
  const initialArgs = box.logs().find((log) => log.command === "codex")!.args;
  assert.ok(
    initialArgs[initialArgs.indexOf("-i") + 1]!.startsWith(
      projectPath(box.dir, "demo") + "/.staging/input-",
    ),
  );
  const followup = { kind: "thread.send", thread: created.thread, text: "追送", files };
  assert.equal(typeof check({ ...followup, files: ["../../outside"] }, "coordinator"), "string");
  assert.equal(typeof check(followup, "thread"), "string");
  box.setResult("@casm " + JSON.stringify(followup));
  recordMessage(box.dir, "demo", "coord", "もう一度", { assurance: "tty" });
  await cycle();
  box.setResult("ok");
  await cycle();
  const log = box
    .logs()
    .filter((l) => l.command === "codex")
    .at(-1)!;
  assert.match(log.args.at(-1)!, /\n> second/);
  assert.ok(!log.args.at(-1)!.includes("> initial"));
  assert.ok(
    !box
      .logs()
      .filter((l) => l.command === "claude")
      .some((l) => l.args.at(-1)!.includes("> second")),
  );
  assert.equal(
    readEvents(box.dir, "demo").filter(
      (e) => e.kind === "message" && e.thread === created.thread && e.attachments?.length,
    ).length,
    1,
  );
});

test("a large group of quoted attachments reaches Codex in full on stdin", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const data = Buffer.alloc(16 * 1024, 10);
  const ids = ["a", "b", "c", "d"].map((name) => stageAttachment(box.dir, "demo", name, data).id);
  const msg = recordMessage(
    box.dir,
    "demo",
    "coord",
    "test",
    { assurance: "tty" },
    { attachments: ids },
  );
  const capture = join(box.root, "stdin-capture");
  writeFileSync(
    join(box.bin, "codex.ts"),
    `#!/usr/bin/env node
import {readFileSync,writeFileSync} from "node:fs";
if (process.argv.at(-1) !== "-") process.exit(3);
writeFileSync(process.env.CAPTURE, readFileSync(0));
writeFileSync(1, '{"type":"thread.started","thread_id":"codex-test"}\\n{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\\n');
`,
  );
  const thread = await newThread(
    box.dir,
    { ...box.env, CAPTURE: capture },
    {
      agent: "codex",
      mode: "read-only",
      project: "demo",
      brief: "read",
      origin: "human",
      attachments: msg.attachments,
    },
  );
  await settle(box.dir);
  assert.equal(readRecord(box.dir, thread.casmId).status, "done");
  const prompt = readFileSync(capture, "utf8");
  assert.equal(prompt.split("\n").filter((l) => l === "> ").length, 4 * (data.length + 1));
  for (const ref of msg.attachments!) assert.ok(prompt.includes(ref.id));
});

// Linux refuses a single argument of 128 KiB or more (E2BIG), so a long prompt goes on stdin even
// without attachments: several full post notices can be delivered in one turn.
test("a long prompt without attachments reaches Codex in full on stdin", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  const capture = join(box.root, "stdin-capture");
  writeFileSync(
    join(box.bin, "codex.ts"),
    `#!/usr/bin/env node
import {readFileSync,writeFileSync} from "node:fs";
if (process.argv.at(-1) !== "-") process.exit(3);
writeFileSync(process.env.CAPTURE, readFileSync(0));
writeFileSync(1, '{"type":"thread.started","thread_id":"codex-test"}\\n{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\\n');
`,
  );
  const brief = "報告".repeat(22 * 1024) + "末尾";
  const thread = await newThread(
    box.dir,
    { ...box.env, CAPTURE: capture },
    { agent: "codex", mode: "read-only", project: "demo", brief, origin: "human" },
  );
  await settle(box.dir);
  assert.equal(readRecord(box.dir, thread.casmId).status, "done");
  assert.ok(readFileSync(capture, "utf8").includes(brief));
});

test("the Hub reserves bounded turns and gives a promoted attachment priority", async (t) => {
  const box = projectBox();
  t.after(box.cleanup);
  // Answer each message so the next claim holds only the other pending message.
  box.setResult('@casm {"kind":"reply","text":"了解"}');
  const pending = ["a", "b"].map((group) => {
    const ids = ["1", "2", "3"].map(
      (n) => stageAttachment(box.dir, "demo", group + n, Buffer.from(group + n)).id,
    );
    return recordMessage(
      box.dir,
      "demo",
      "coord",
      group,
      { assurance: "tty" },
      { attachments: ids },
    );
  });
  changeMessage(box.dir, "demo", "coord", pending[1]!.seq, "promote", "owner");
  for (const index of [1, 0]) {
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const claim = readEvents(box.dir, "demo").findLast((e) => e.kind === "queue.claimed");
    assert.deepEqual(claim?.seqs, [pending[index]!.seq]);
    const prompt = box.logs().at(-1)!.args.at(-1)!;
    assert.ok(prompt.includes(pending[index]!.attachments![0]!.id));
    assert.ok(!prompt.includes(pending[1 - index]!.attachments![0]!.id));
  }
});

const mounted = (args: string[], path: string) =>
  args.some((flag, i) => flag === "--ro-bind" && args[i + 1] === path && args[i + 2] === path);

test(
  "agy starts with the shelf mounted and a later image in a turn-specific read-only mount",
  { skip: process.platform !== "linux" && "Linux only" },
  async (t) => {
    const box = projectBox();
    t.after(box.cleanup);
    writeFileSync(
      join(box.bin, "agy.ts"),
      `#!/usr/bin/env node
import {readFileSync,writeFileSync} from "node:fs";
const arg = process.argv.find(arg=>arg.startsWith("-p="));
const input = arg.match(/^> read_file: (.+)$/m);
if (input && readFileSync(input[1], "ascii") !== "GIF89a") process.exit(2);
writeFileSync(1, JSON.stringify({event:"result",result:{conversation_id:"agy-session",status:"SUCCESS",response:"ok"}})+"\\n");
`,
    );
    const worker = await newThread(box.dir, box.env, {
      project: "demo",
      agent: "agy",
      mode: "read-only",
      brief: "start",
      origin: "human",
    });
    await settle(box.dir);
    const shelf = join(projectPath(box.dir, "demo"), "files");
    assert.ok(existsSync(shelf));
    assert.ok(mounted(box.bwrapLogs()[0]!, shelf));
    const staged = stageAttachment(box.dir, "demo", "demo.gif", Buffer.from("GIF89a"));
    recordMessage(
      box.dir,
      "demo",
      worker.thread,
      "read",
      { assurance: "tty" },
      { attachments: [staged.id] },
    );
    await runHub(box.dir, box.env, hubOnce);
    await settle(box.dir);
    const args = box.bwrapLogs().at(-1)!;
    const path = args.find((arg) => arg.startsWith("-p="))!.match(/^> read_file: (.+)$/m)![1]!;
    assert.ok(mounted(args, dirname(path)));
    assert.equal(readRecord(box.dir, worker.casmId).turns.at(-1)!.status, "done");
  },
);
