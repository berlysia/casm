import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  openSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cliPath } from "../src/proc.ts";
import { atomicWrite, listRecords, processStart, saveRecord } from "../src/state.ts";
import {
  append,
  archiveProject,
  deleteProject,
  initProject,
  listProjects,
  projectPath,
  readConfig,
  readEvents,
  unarchiveProject,
} from "../src/project/store.ts";
import {
  answer,
  close,
  recordAnswer,
  recordClose,
  recordMessage,
  say,
  send,
} from "../src/project/human.ts";
import { writeByPerson } from "../src/project/memory.ts";
import { renew } from "../src/project/coordinator.ts";
import { runHub } from "../src/project/hub.ts";
import { newThread } from "../src/project/thread.ts";
import { notifyOnce } from "../src/project/web/notify.ts";
import { listProposals } from "../src/project/web/proposals.ts";
import { parentRecord } from "./helpers.ts";
import { human, hubOnce, projectBox } from "./project-helpers.ts";

const proof = { assurance: "tty" } as const;
const web = {
  owner: "me",
  host: "hub.example",
  port: 7417,
  httpsPort: 443,
  notify: { ntfy: null },
};
const refused = { exitCode: 2 };
const busy = { exitCode: 4 };

test("legacy projects keep their identity across transitions, and stale confirmations fail", (t) => {
  const { dir, cleanup } = projectBox();
  t.after(cleanup);
  const path = join(projectPath(dir, "demo"), "project.json");
  const legacy = JSON.parse(readFileSync(path, "utf8"));
  delete legacy.projectId;
  delete legacy.revision;
  atomicWrite(path, JSON.stringify(legacy));
  const original = readConfig(dir, "demo");
  assert.equal(original.revision, 0);
  const archived = archiveProject(dir, "demo", {
    ...proof,
    revision: 0,
    projectId: original.projectId,
  });
  assert.equal(archived.revision, 1);
  assert.ok(Date.parse(archived.archivedAt!));
  assert.deepEqual(listProjects(dir), []);
  assert.deepEqual(listProjects(dir, "archived"), ["demo"]);
  assert.deepEqual(listProjects(dir, "all"), ["demo"]);
  assert.throws(() => archiveProject(dir, "demo", proof), refused);
  assert.throws(() => unarchiveProject(dir, "demo", { ...proof, revision: 0 }), refused);
  const restored = unarchiveProject(dir, "demo", proof);
  assert.equal(restored.projectId, original.projectId);
  assert.equal(restored.revision, 2);
  assert.equal(restored.archivedAt, undefined);
  assert.deepEqual(listProjects(dir), ["demo"]);
  assert.throws(() => unarchiveProject(dir, "demo", proof), refused);
  assert.deepEqual(
    readEvents(dir, "demo").map((e) => [e.kind, e.origin, e.assurance, e.revision]),
    [
      ["project.archived", "human", "tty", 1],
      ["project.unarchived", "human", "tty", 2],
    ],
  );
});

test("archived projects refuse writers and explicit starts and retain their notification cursor", async (t) => {
  const { dir, env, cleanup } = projectBox();
  t.after(cleanup);
  const delivered: string[] = [];
  const notify = () =>
    notifyOnce(dir, web, async (body) => {
      delivered.push(body);
    });
  await notify();
  const cursor = join(dir, "web", "notify.json");
  const before = readFileSync(cursor, "utf8");
  append(dir, "demo", {
    kind: "ask",
    origin: "agent",
    thread: "coord",
    question: "確認",
    options: [
      { label: "進める", consequence: "続行" },
      { label: "止める", consequence: "中断" },
    ],
    recommended: 0,
    irreversible: true,
  });
  archiveProject(dir, "demo", proof);
  const thread = "t-0123abcd";
  for (const write of [
    () => say(dir, "demo", "hi", {}, human, false),
    () => send(dir, "demo", thread, "hi", {}, human, false),
    () => recordMessage(dir, "demo", "coord", "hi", proof),
    () => recordAnswer(dir, "demo", "c-1", "1", proof),
    () => recordClose(dir, "demo", thread, undefined, proof),
    () => answer(dir, "demo", "c-1", "1", {}, human),
    () => close(dir, "demo", thread, undefined, {}, human),
  ])
    assert.throws(write, { ...refused, message: /archived/ });
  await assert.rejects(
    newThread(dir, env, { project: "demo", agent: "codex", brief: "hi", origin: "human" }),
    refused,
  );
  await assert.rejects(renew(dir, env, "demo", human), refused);
  await assert.rejects(runHub(dir, env, hubOnce), refused);
  assert.deepEqual(await runHub(dir, env, { once: true, maxConcurrent: 1 }), { woke: 0 });
  await notify();
  assert.equal(readFileSync(cursor, "utf8"), before);
  assert.deepEqual(delivered, []);
  unarchiveProject(dir, "demo", proof);
  await notify();
  assert.equal(delivered.length, 1);
});

test("live sessions and working threads independently block archive and delete", (t) => {
  const { dir, cleanup } = projectBox();
  t.after(cleanup);
  parentRecord(dir, null);
  const record = listRecords(dir)[0]!;
  record.project = { name: "demo", thread: "coord", role: "coordinator" };
  record.status = "running";
  record.pid = process.pid;
  record.processStart = processStart(process.pid);
  saveRecord(dir, record);
  const checkBusy = () => {
    assert.throws(() => archiveProject(dir, "demo", proof), busy);
    assert.throws(() => deleteProject(dir, "demo"), busy);
  };
  checkBusy();
  record.processStart = "stale";
  saveRecord(dir, record);
  archiveProject(dir, "demo", proof);
  assert.equal(listRecords(dir)[0]?.status, "failed");
  unarchiveProject(dir, "demo", proof);
  append(dir, "demo", { kind: "thread.created", origin: "human", thread: "t-0123abcd" });
  checkBusy();
});

test("delete keeps the git worktree, branch, records and symlink targets; recreation gets a new id", async (t) => {
  const { dir, repo, cleanup } = projectBox();
  t.after(cleanup);
  parentRecord(dir, null);
  const record = listRecords(dir)[0]!;
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  const wt = join(dir, "worktrees", record.casmId);
  mkdirSync(join(dir, "worktrees"), { mode: 0o700 });
  git("worktree", "add", "-qb", "casm-test", wt);
  const ref = join(repo, ".git/refs/heads/casm-test");
  const commit = readFileSync(ref, "utf8");
  record.project = { name: "demo", thread: "t-0123abcd", role: "thread" };
  record.mode = "worktree";
  record.worktree = {
    repo,
    path: wt,
    branch: "casm-test",
    base: commit.trim(),
    head: commit.trim(),
    commits: 0,
    removed: false,
    error: null,
  };
  saveRecord(dir, record);
  for (const role of ["thread", "coordinator"]) {
    const home = join(dir, "codex-home-demo-" + role);
    mkdirSync(home, { mode: 0o700 });
    symlinkSync(join(wt, ".gitkeep"), join(home, "auth.json"));
  }
  initProject(dir, { name: "other", repo });
  await notifyOnce(dir, web, async () => {});
  const old = readConfig(dir, "demo");
  deleteProject(dir, "demo", old);
  assert.deepEqual(listProjects(dir, "all"), ["other"]);
  assert.deepEqual(readdirSync(join(dir, "trash")), []);
  assert.equal(existsSync(join(dir, "codex-home-demo-thread")), false);
  assert.equal(existsSync(join(dir, "codex-home-demo-coordinator")), false);
  assert.deepEqual(
    Object.keys(JSON.parse(readFileSync(join(dir, "web/notify.json"), "utf8")).projects),
    ["other"],
  );
  assert.equal(readFileSync(ref, "utf8"), commit);
  assert.ok(existsSync(join(repo, ".gitkeep")));
  assert.ok(existsSync(join(wt, ".gitkeep")));
  assert.deepEqual(listRecords(dir), [record]);
  initProject(dir, { name: "demo", repo });
  assert.notEqual(readConfig(dir, "demo").projectId, old.projectId);
  assert.throws(() => deleteProject(dir, "demo", old), refused);
});

test("symlinked project, worker home and trash are refused before disposal", (t) => {
  const { dir, repo, cleanup } = projectBox();
  t.after(cleanup);
  const project = projectPath(dir, "demo");
  const home = join(dir, "codex-home-demo-thread");
  const trash = join(dir, "trash");
  for (const path of [home, trash, project]) {
    if (path === project) renameSync(project, project + ".original");
    else if (path === trash && existsSync(trash)) renameSync(trash, trash + ".original");
    symlinkSync(repo, path);
    assert.throws(() => deleteProject(dir, "demo"), { exitCode: 3 });
    assert.ok(existsSync(join(repo, ".gitkeep")));
    renameSync(path, path + ".link");
    if (path !== project) assert.ok(existsSync(join(project, "project.json")));
  }
});

test("CLI filters, human confirmation, read-only archive and agent proposals", (t) => {
  const { dir, env, repo, cleanup } = projectBox();
  t.after(cleanup);
  const output = join(dir, "cli-output");
  const run = (...args: string[]) => {
    const fd = openSync(output, "w", 0o600);
    try {
      const result = spawnSync(process.execPath, [cliPath, ...args], {
        env: { ...env, CASM_SELF: "agent-session" },
        stdio: ["ignore", fd, fd],
      });
      if (result.error) throw result.error;
      return { code: result.status, text: readFileSync(output, "utf8") };
    } finally {
      closeSync(fd);
    }
  };
  // Give just this child the TTY flags checked by requireHuman.
  const asPerson = (...args: string[]) =>
    execFileSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript,process.stdin.isTTY=true%3Bprocess.stderr.isTTY=true",
        cliPath,
        ...args,
      ],
      { env, stdio: "ignore" },
    );
  const terminal = (...args: string[]) => asPerson("project", ...args);
  writeByPerson(dir, "demo", { topic: "remove", text: "temporary", op: "replace" });
  const deletion = ["memory", "delete", "demo", "remove"];
  assert.match(run("memory", "--help").text, /casm memory delete <project> <topic> --yes/);
  assert.equal(run(...deletion).code, 2);
  assert.equal(run(...deletion, "--yes").code, 13);
  asPerson(...deletion, "--yes");
  assert.equal(run("memory", "read", "demo", "remove").code, 3);
  assert.equal(readEvents(dir, "demo").at(-1)?.assurance, "tty");
  assert.equal(run("project", "init", "bypass", "--cwd", repo).code, 13);
  assert.equal(run("project", "archive", "demo").code, 13);
  assert.equal(run("project", "delete", "demo").code, 2);
  writeByPerson(dir, "demo", { topic: "note", text: "saved", op: "replace" });
  terminal("archive", "demo");
  assert.deepEqual(JSON.parse(run("project", "list", "--json").text), []);
  assert.match(run("memory", "read", "demo", "note").text, /saved/);
  for (const flag of ["--archived", "--all"])
    assert.equal(JSON.parse(run("project", "list", flag, "--json").text)[0].name, "demo");
  for (const args of [
    ["inbox", "demo"],
    ["thread", "list", "demo"],
    ["thread", "read", "demo", "coord"],
    ["files", "list", "demo"],
  ])
    assert.equal(run(...args).code, 0);
  for (const args of [
    ["memory", "write", "demo", "x", "--", "hi"],
    ["files", "add", "demo", "x", repo],
  ])
    assert.match(run(...args).text, /archived/);
  terminal("unarchive", "demo");
  terminal("delete", "demo", "--yes");
  const propose = () => run("project", "propose", "next", "--cwd", repo);
  assert.match(propose().text, /web\.json/);
  atomicWrite(join(dir, "web.json"), JSON.stringify(web));
  assert.match(propose().text, /許可されたリポジトリ/);
  atomicWrite(join(dir, "web.json"), JSON.stringify({ ...web, repos: [repo] }));
  assert.equal(propose().code, 0);
  assert.equal(listProposals(dir)[0]?.from, "agent-session");
  assert.equal(propose().code, 2);
});
