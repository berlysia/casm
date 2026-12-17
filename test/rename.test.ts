import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  configDirectory,
  stateDirectory,
  readRecord,
  saveRecord,
  findRecord,
} from "../src/state.ts";
import { workerInstructions } from "../src/profile.ts";
import { commonSources } from "../src/project/project-instructions.ts";
import { read, BYTE_LIMIT } from "../src/project/protocol.ts";
import { publication } from "../src/project/change-message.ts";
import { detachedHubEnv, startHub, serviceRestart } from "../src/project/runtime.ts";
import { threadDiff } from "../src/project/web/diff.ts";
import { projectDiagnostics } from "../src/project/diagnostics.ts";
import { resume } from "../src/run.ts";
import { cli, git, sandbox } from "./helpers.ts";
import { fixture } from "./project-delivery-fixture.ts";

for (const kind of ["state", "config"]) {
  for (const names of [[], ["casm"], ["pedum"], ["pedum", "casm"]]) {
    test(kind + " roots " + (names.join("+") || "absent"), async (t) => {
      const box = sandbox();
      t.after(box.cleanup);
      const parent = join(box.root, "custom");
      const env = { ...box.env, [kind === "state" ? "XDG_STATE_HOME" : "XDG_CONFIG_HOME"]: parent };
      const resolve = kind === "state" ? stateDirectory : configDirectory;
      for (const name of names) mkdirSync(join(parent, name), { recursive: true, mode: 0o700 });
      const old = join(parent, "casm");
      const next = join(parent, "pedum");
      const selected = names.includes("pedum") ? next : old;
      if (names.length === 2) {
        assert.throws(() => resolve(env), { exitCode: 3 });
        if (kind === "state") await assert.rejects(startHub(old, env), { exitCode: 3 });
      } else {
        assert.equal(resolve(env), selected);
        if (!names.length) assert.equal(existsSync(parent), false);
        if (kind === "config" && names.length) {
          writeFileSync(join(selected, "worker-instructions.md"), "role");
          writeFileSync(join(selected, "project-instructions.txt"), "/example");
          assert.equal(workerInstructions(env), "role");
          assert.deepEqual(commonSources(env), ["/example"]);
        }
      }
      const child =
        kind === "state" && names.length < 2
          ? detachedHubEnv(selected, { ...box.env, INVOCATION_ID: "web" })
          : env;
      assert.equal(child.INVOCATION_ID, undefined);
      const result = await cli(child, ["hub", "status", "--json"]);
      assert.equal(result.code, names.length === 2 ? 3 : 0, result.stderr);
      if (names.length === 2)
        assert.ok(result.stderr.includes(old) && result.stderr.includes(next));
      assert.equal(existsSync(next), names.includes("pedum"));
      assert.equal(existsSync(old), names.includes("casm") || (kind === "state" && !names.length));
      for (const dir of [".local/state", ".config"])
        assert.equal(existsSync(join(box.root, dir, "pedum")), false);
    });
  }
}

test("control markers are exact, paired by payload and charged at received size", () => {
  const body = '{"kind":"post","text":"済"}';
  const old = "@casm " + body;
  const next = "@pedum " + body;
  for (const name of ["@casm", "@pedum"]) {
    for (const marker of [" " + name + " ", name + "\t", name, name + "x ", name + "　"]) {
      assert.equal(read(marker + body, "thread").events.length, 0);
    }
    assert.equal(
      read(" " + name + ' {"kind":"thread.send"}', "coordinator").rejected[0]?.reason,
      "misplaced prefix",
    );
    assert.equal(
      publication({ kind: "pr", description: "info\n" + name + " " + body }, "fallback", "t")
        .description,
      "",
    );
    const raw = name + " " + body;
    const twin = name === "@casm" ? next : old;
    const padded = name + "  " + body + " \t";
    const budget = { lines: 0, bytes: 0 };
    assert.equal(read(padded + "\n" + twin, "thread", budget).events.length, 1);
    assert.deepEqual(budget, { lines: 1, bytes: Buffer.byteLength(padded) });
    const full = raw + " ".repeat(BYTE_LIMIT - Buffer.byteLength(raw));
    assert.equal(read(full, "thread").events.length, 1);
    assert.equal(read(full + " ", "thread").rejected[0]?.bytes, BYTE_LIMIT + 1);
  }
  for (const lines of [
    [old, next, old],
    [next, next, old],
    [next, old, old, next],
  ]) {
    assert.equal(read(lines.join("\r\n"), "thread").events.length, 2);
  }
  const feedback = '{"kind":"feedback","target":"x","actual":"x","attempt":"x","expected":"x"}';
  const result = read("@pedum " + feedback + "\n@casm " + feedback, "thread", {
    lines: 20,
    bytes: BYTE_LIMIT,
  });
  assert.equal(result.feedback?.extra, false);
  assert.deepEqual(result.rejected, []);
});

for (const name of ["casm", "pedum"]) {
  test(
    name + " resumes by registered handle, shows the diff and delivers the exact branch",
    async (t) => {
      const w = await fixture(t);
      const record = readRecord(w.dir, w.casmId);
      const handle = "codex:" + name + "-" + w.casmId;
      const tree = record.worktree!;
      const branch = name + "/" + w.casmId.slice(0, 8);
      if (name === "pedum") git(tree.path, "branch", "-m", branch);
      record.aliases[0] = handle;
      tree.branch = branch;
      saveRecord(w.dir, record);
      const alternate = name === "casm" ? "pedum" : "casm";
      assert.equal(findRecord(w.dir, "codex:" + alternate + "-" + w.casmId), null);
      w.setResult('@pedum {"kind":"state","state":"review_ready"}');
      const resumed = await resume(
        handle,
        "continue",
        30,
        { ...w.env, FAKE_WRITE: "second.txt" },
        w.dir,
      );
      assert.equal(resumed.casmId, w.casmId);
      assert.equal(resumed.status, "done");
      const diff = await threadDiff(w.dir, w.view());
      assert.equal(diff?.branch, branch);
      assert.match(diff!.patch, /second.txt/);
      for (const bad of [
        branch + "x",
        branch + "/other",
        name + "/" + (branch.endsWith("00000000") ? "11111111" : "00000000"),
        name + "/ABCDEFGH",
        "other/" + branch.slice(-8),
      ]) {
        git(tree.path, "branch", "-m", bad);
        assert.equal(git(tree.path, "rev-parse", "refs/heads/" + bad), resumed.worktree!.head);
        resumed.worktree!.branch = bad;
        saveRecord(w.dir, resumed);
        assert.equal(await threadDiff(w.dir, w.view()), null);
        assert.throws(w.plan, /作業ブランチの確定した head/);
      }
      git(tree.path, "branch", "-m", branch);
      resumed.worktree!.branch = branch;
      saveRecord(w.dir, resumed);
      const inbox = await cli(w.env, ["inbox", "demo", "--json"]);
      assert.equal(inbox.code, 0, inbox.stderr);
      assert.deepEqual(JSON.parse(inbox.stdout).diagnostics.roots, {
        state: w.dir,
        config: configDirectory(w.env),
      });
      w.approve(w.plan().id);
      assert.equal(projectDiagnostics(w.dir, "demo").originChange?.pendingApprovals, 1);
      w.run();
      assert.equal(w.view().state, "done", JSON.stringify(w.view().delivery));
    },
  );
}

test("Linux unit fallback probes the old spelling first and uses the available service", async (t) => {
  const box = sandbox();
  t.after(box.cleanup);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.after(() => Object.defineProperty(process, "platform", platform));
  Object.defineProperty(process, "platform", { value: "linux" });
  const calls: string[][] = [];
  await assert.rejects(
    serviceRestart(box.dir, "web", {
      run: (_command, args) => {
        calls.push(args);
        return {
          status: args.includes("is-active") && args.includes("pedum-web.service") ? 0 : 1,
          stderr: "test",
        };
      },
    }),
    /restart pedum-web.service failed/,
  );
  assert.deepEqual(
    calls.map((args) => args.at(-1)),
    ["casm-web.service", "pedum-web.service", "pedum-web.service"],
  );
  const log = join(box.root, "units");
  writeFileSync(
    join(box.bin, "systemctl"),
    [
      "#!/bin/sh",
      'echo "$*" >> "$CALLS"',
      'case "$*" in',
      '  *"show "*"casm-hub") echo not-found ;;',
      '  *"show "*"pedum-hub") echo loaded ;;',
      "  *) exit 1 ;;",
      "esac",
    ].join("\n"),
    { mode: 0o700 },
  );
  await assert.rejects(startHub(box.dir, { ...box.env, CALLS: log }), /サービスを起動できません/);
  assert.match(readFileSync(log, "utf8"), /casm-hub\n.*pedum-hub\n--user start pedum-hub\n$/);
});
