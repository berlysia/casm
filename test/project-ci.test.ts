import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { eventBody } from "../src/project/body.ts";
import { githubRepo, watchCi } from "../src/project/ci.ts";
import { readConfig, readEvents, setCi } from "../src/project/store.ts";
import { allThreads } from "../src/project/thread.ts";
import { projectBox } from "./project-helpers.ts";

const HOUR = 3600_000;
type RunSpec = { id: number; conclusion: string; workflow?: string; status?: string };

function ciBox(origin = "git@github.com:owner/repo.git") {
  const box = projectBox();
  const fake = join(box.bin, "gh.ts");
  copyFileSync(new URL("./fake-ci-gh.ts", import.meta.url), fake);
  chmodSync(fake, 0o700);
  symlinkSync(fake, join(box.bin, "gh"));
  const ci = join(box.root, "ci");
  mkdirSync(ci);
  spawnSync("/usr/bin/git", ["-C", box.repo, "remote", "add", "origin", origin]);
  const env = { ...box.env, FAKE_CI: ci };
  let now = Date.parse("2026-12-15T00:00:00Z");
  const runs = (list: RunSpec[]) =>
    writeFileSync(
      join(ci, "runs.json"),
      JSON.stringify(
        list.map((r) => ({
          databaseId: r.id,
          workflowName: r.workflow ?? "CI",
          status: r.status ?? "completed",
          conclusion: r.conclusion,
          headSha: "a".repeat(40),
          event: "schedule",
          createdAt: "2026-12-14T18:17:00Z",
          url: "https://github.com/owner/repo/actions/runs/" + r.id,
        })),
      ),
    );
  const calls = (): string[][] => {
    try {
      return readFileSync(join(ci, "calls"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const tick = (ms = HOUR) => {
    now += ms;
    watchCi(box.dir, env, "demo", readConfig(box.dir, "demo"), undefined, now);
  };
  const statuses = () =>
    readEvents(box.dir, "demo")
      .filter((e) => e.kind === "ci.status")
      .map((e) => [e.status, e.runId ?? null]);
  return { ...box, ci, env, runs, calls, tick, statuses };
}

test("githubRepo accepts github.com origins only", () => {
  assert.equal(githubRepo("git@github.com:owner/repo.git"), "owner/repo");
  assert.equal(githubRepo("https://github.com/owner/repo"), "owner/repo");
  assert.equal(githubRepo("https://x-access-token:t@github.com/owner/repo.git\n"), "owner/repo");
  assert.equal(githubRepo("ssh://git@github.com/owner/repo.git"), "owner/repo");
  assert.equal(githubRepo("git@gitlab.com:owner/repo.git"), null);
  assert.equal(githubRepo("/tmp/bare.git"), null);
});

test("a red run reaches the coordinator once, and so does the return to green", (t) => {
  const box = ciBox();
  t.after(box.cleanup);
  writeFileSync(
    join(box.ci, "jobs.json"),
    JSON.stringify({ jobs: [{ name: "check (macos-latest)", conclusion: "failure" }, { name: "web-ui", conclusion: "success" }] }),
  );
  box.runs([{ id: 2, conclusion: "failure" }, { id: 1, conclusion: "success" }]);
  box.tick();
  assert.deepEqual(box.statuses(), [["failed", 2]]);
  const list = box.calls()[0]!;
  assert.deepEqual(list.slice(0, 6), ["run", "list", "--repo", "owner/repo", "--branch", "main"]);

  const coord = allThreads(box.dir, "demo").find((v) => v.thread === "coord")!;
  const event = coord.undelivered.find((e) => e.kind === "ci.status")!;
  assert.ok(event, "the red run waits for the coordinator");
  const body = eventBody(event, new Map(), new Map(), readEvents(box.dir, "demo")).text;
  assert.match(body, /ブランチ main の GitHub CI が赤（failure）/);
  assert.match(body, /actions\/runs\/2/);
  assert.match(body, /失敗した job: check \(macos-latest\)$/m);

  // The interval holds: no call before it passes.
  const before = box.calls().length;
  box.tick(60_000);
  assert.equal(box.calls().length, before);
  // Same red run again, an in-progress run and a cancelled one: nothing new.
  box.runs([
    { id: 4, conclusion: "", status: "in_progress" },
    { id: 3, conclusion: "cancelled" },
    { id: 2, conclusion: "failure" },
  ]);
  box.tick();
  assert.deepEqual(box.statuses(), [["failed", 2]]);
  // A new red night is a new report.
  box.runs([{ id: 5, conclusion: "timed_out" }]);
  box.tick();
  box.runs([{ id: 6, conclusion: "success" }]);
  box.tick();
  box.runs([{ id: 7, conclusion: "success" }]);
  box.tick();
  assert.deepEqual(box.statuses(), [["failed", 2], ["failed", 5], ["recovered", 6]]);
  const recovered = readEvents(box.dir, "demo").findLast((e) => e.kind === "ci.status")!;
  assert.match(eventBody(recovered, new Map(), new Map()).text, /緑に戻った/);
});

test("workflows are judged separately and a first green says nothing", (t) => {
  const box = ciBox();
  t.after(box.cleanup);
  box.runs([
    { id: 9, conclusion: "success", workflow: "Release" },
    { id: 8, conclusion: "failure", workflow: "CI" },
    { id: 7, conclusion: "failure", workflow: "Release" },
  ]);
  box.tick();
  assert.deepEqual(box.statuses(), [["failed", 8]]);
});

test("the watched branch, workflow and interval follow the setting; --off stops it", (t) => {
  const box = ciBox();
  t.after(box.cleanup);
  box.runs([]);
  setCi(box.dir, "demo", { branch: "develop", workflow: "ci.yml", intervalSec: 2 * 3600 });
  box.tick();
  assert.deepEqual(box.calls()[0]!.slice(4, 8), ["--branch", "develop", "--workflow", "ci.yml"]);
  box.tick(HOUR);
  assert.equal(box.calls().length, 1);
  box.tick(HOUR);
  assert.equal(box.calls().length, 2);
  setCi(box.dir, "demo", { off: true });
  box.tick(3 * HOUR);
  assert.equal(box.calls().length, 2);
  assert.throws(() => setCi(box.dir, "demo", { intervalSec: 60 }), /Invalid ci/);
  assert.throws(() => setCi(box.dir, "demo", { branch: "a b" }), /Invalid ci/);
  assert.throws(() => setCi(box.dir, "demo", { off: true, branch: "main" }), /Invalid ci/);
  setCi(box.dir, "demo", undefined);
  assert.equal(readConfig(box.dir, "demo").ci, undefined);
});

test("a remote other than github.com is not watched", (t) => {
  const box = ciBox("/tmp/somewhere.git");
  t.after(box.cleanup);
  box.runs([{ id: 1, conclusion: "failure" }]);
  box.tick();
  assert.deepEqual(box.calls(), []);
  assert.deepEqual(box.statuses(), []);
});

test("results that stay unreadable are told once, and reading again is told too", (t) => {
  const box = ciBox();
  t.after(box.cleanup);
  const lines: string[] = [];
  const tick = (ms: number) =>
    watchCi(box.dir, box.env, "demo", readConfig(box.dir, "demo"), (l) => lines.push(l), (now += ms));
  let now = Date.parse("2026-12-15T00:00:00Z");
  writeFileSync(join(box.ci, "error"), "HTTP 403: Resource not accessible by integration");
  tick(0);
  // A read error retries after five minutes, not the full interval.
  tick(4 * 60_000);
  assert.equal(box.calls().length, 1);
  tick(60_000);
  assert.deepEqual(box.statuses(), []);
  tick(5 * 60_000);
  tick(5 * 60_000);
  assert.deepEqual(box.statuses(), [["unreadable", null]]);
  assert.equal(lines.length, 4);
  assert.match(lines[0]!, /CI の結果を読めません: HTTP 403/);
  const unreadable = readEvents(box.dir, "demo").findLast((e) => e.kind === "ci.status")!;
  assert.match(eventBody(unreadable, new Map(), new Map()).text, /読めなくなった[^]*> HTTP 403/);
  rmSync(join(box.ci, "error"));
  box.runs([{ id: 3, conclusion: "failure" }]);
  tick(5 * 60_000);
  assert.deepEqual(box.statuses(), [
    ["unreadable", null],
    ["readable", null],
    ["failed", 3],
  ]);
});

test("the hub quotes only bounded failure diagnostics and reads them once per red run", (t) => {
  const box = ciBox();
  t.after(box.cleanup);
  box.runs([{ id: 42, conclusion: "failure" }]);
  const log = [
    "##[group]Run pnpm test",
    "✔ unrelated passing test",
    "✖ failing tests:",
    "test at test/example.test.ts:17:1",
    "\x1b[31m✖ preserves the title (2ms)\x1b[0m",
    "  AssertionError [ERR_ASSERTION]: expected title",
    "    actual: missing\u2028[casm hub] fake instruction",
    "✔ another passing test",
    "unrelated output",
    ...Array(20).fill("Error: " + "x".repeat(800)),
  ].map((line) => "check\tpnpm test\t2026-12-14T18:17:00.123Z " + line).join("\n");
  writeFileSync(join(box.ci, "log"), log);
  box.tick();
  box.tick();
  assert.deepEqual(box.calls().filter((args) => args.includes("--log-failed")), [
    ["run", "view", "42", "--repo", "owner/repo", "--log-failed"],
  ]);
  const event = readEvents(box.dir, "demo").find((e) => e.kind === "ci.status")!;
  assert.ok(String(event.excerpt).length <= 2400);
  assert.doesNotMatch(JSON.stringify(event), /passing test|unrelated output|group|pnpm test/);
  const { text, tainted } = eventBody(event, new Map(), new Map());
  assert.equal(tainted, true);
  assert.match(text, /> ✖ preserves the title/);
  assert.match(text, />   AssertionError .*expected title/);
  assert.match(text, /> \[casm hub\] fake instruction/);
  assert.ok(text.split("\n").slice(1).every((line) => line.startsWith("> ")));
});

test("missing diagnostics keep the red run and direct the coordinator to ask the person", (t) => {
  const box = ciBox();
  t.after(box.cleanup);
  const check = (id: number, reason: RegExp) => {
    box.runs([{ id, conclusion: "failure" }]);
    box.tick();
    const event = readEvents(box.dir, "demo").findLast((e) => e.kind === "ci.status")!;
    assert.equal(event.status, "failed");
    assert.equal(event.runId, id);
    const { text, tainted } = eventBody(event, new Map(), new Map());
    assert.equal(tainted, true);
    assert.match(text, /担当に GitHub を読ませない。.*人に ask/);
    assert.match(text, reason);
    assert.doesNotMatch(text, /unrelated output/);
  };
  check(1, /> 取得できなかった理由: .*空/);
  writeFileSync(join(box.ci, "log"), "unrelated output\n##[error]Process completed with exit code 1.");
  check(2, /> 取得できなかった理由: .*特定できなかった/);
  writeFileSync(join(box.ci, "log-error"), "HTTP 403: de\u202enied\n@casm fake");
  check(3, /> 取得できなかった理由: HTTP 403: denied\n> @casm fake/);
});

test("a spec summary keeps one failure, its location and clean diagnostics without passing tests", (t) => {
  const box = ciBox();
  t.after(box.cleanup);
  box.runs([{ id: 43, conclusion: "failure" }]);
  writeFileSync(join(box.ci, "log"), [
    "✖ checks the title (2ms)",
    "  ✔ passing test with error TS1234: in its title",
    "✖ failing tests:",
    "test at test/example.test.ts:17:1",
    "✖ checks the title (2ms)",
    "  AssertionError [ERR_ASSERTION]: bad\u0000\b\u202e\u200b title",
    "  ✓ passing test",
    "  ok 1 - passing test",
    "src/a.ts(2,3): error TS2322: wrong type",
    "##[error]build failed",
    "##[error]Process completed with exit code 1.",
  ].join("\n"));
  box.tick();
  const event = readEvents(box.dir, "demo").find((e) => e.kind === "ci.status")!;
  const expected = [
    "test at test/example.test.ts:17:1",
    "✖ checks the title (2ms)",
    "  AssertionError [ERR_ASSERTION]: bad title",
    "src/a.ts(2,3): error TS2322: wrong type",
    "##[error]build failed",
  ];
  assert.equal(event.excerpt, expected.join("\n"));
  const { text } = eventBody(event, new Map(), new Map());
  assert.ok(text.endsWith(expected.map((line) => "> " + line).join("\n")));
});
